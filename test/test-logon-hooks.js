// Logon plugins can accept or reject a logon, with a callback or a promise.
// Plugins written for the old interface, which return nothing, still run and
// are not waited for.

var net = require('net'),
    chai = require('chai'),
    assert = chai.assert,
    Server = require('../src/Server.js'),
    makeConfig = require('./helpers').makeConfig;

var PORT = 15590;
var ROOM = 'hook-room';

function message(method, data) {
    return JSON.stringify({ method: method, data: data }) + '\r\n';
}

function logon(userId, extra) {
    return message('logon', Object.assign({ userId: userId, version: 'test', roomId: ROOM }, extra || {}));
}

// A raw TCP client that collects the server's replies, one per line.
function connect() {
    return new Promise((resolve, reject) => {
        var socket = net.createConnection({ host: '127.0.0.1', port: PORT }, () => resolve(client));
        var lines = [], waiting = [], buffer = '';
        var client = {
            socket: socket,
            send: (text) => socket.write(text),
            // The next reply from the server, parsed.
            reply: (timeoutMs) => new Promise((resolve, reject) => {
                if (lines.length) return resolve(lines.shift());
                var timer = setTimeout(() => reject(new Error('no reply')), timeoutMs || 2000);
                waiting.push((line) => { clearTimeout(timer); resolve(line); });
            }),
            close: () => socket.destroy()
        };
        socket.on('data', (d) => {
            buffer += d;
            var parts = buffer.split('\r\n');
            buffer = parts.pop();
            parts.filter(Boolean).forEach((p) => {
                var line = JSON.parse(p);
                if (waiting.length) waiting.shift()(line); else lines.push(line);
            });
        });
        socket.on('error', reject);
    });
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// What the test plugin does depends on the user name, so one server covers
// every case.
var oldStyleCalls = [];
var pending = [];

function testPlugin(name, session, data, done) {
    var user = data.userId;
    if (user === 'callback_reject') return done(new Error('Not on the list'));
    if (user === 'string_reject') return done('Banned');
    if (user === 'promise_reject') return done(); // promisePlugin rejects it
    if (user === 'throws') throw new Error('Plugin crashed');
    if (user === 'needs_password') return done(data.password === 'secret' ? null : new Error('Wrong password'));
    if (user === 'slow_accept') return setTimeout(done, 100);
    if (user === 'never') return; // never calls back
    if (user === 'held') return pending.push(done);
    if (user === 'token') { data.userId = 'renamed_by_token'; return done(); }
    done();
}

var promisePlugin = {
    call: function(name, session, data) {
        if (data.userId === 'promise_reject') return Promise.reject(new Error('Promise said no'));
        if (data.userId === 'never') return new Promise(() => {});
        return Promise.resolve();
    }
};

// Written for the old interface: three parameters, returns nothing.
var oldStylePlugin = {
    call: function(name, session, data) {
        oldStyleCalls.push({ name: name, userId: data.userId, hasSocket: !!session._socket });
    }
};

describe('logon hooks', function() {
    this.timeout(10000);
    var server;

    before((done) => {
        server = new Server(makeConfig(PORT, {
            hookTimeout: 300,
            hookPlugins: { logon: { plugins: [testPlugin, promisePlugin, oldStylePlugin] } }
        }));
        server.start(done);
    });

    after((done) => {
        server.close(() => done());
    });

    function isOnline(userId) {
        var inRoom = false;
        var room = server._rooms[ROOM];
        if (room) room._sessions.each((s) => { if (s.id === userId) inRoom = true; });
        return inRoom || server._userList[userId] !== undefined;
    }

    function expectRejected(userId, expectedMessage) {
        return connect().then((c) => {
            c.send(logon(userId));
            return c.reply().then((reply) => {
                assert.equal(reply.method, 'error');
                assert.equal(reply.data.message, expectedMessage);
                assert.isFalse(isOnline(userId), userId + ' is online after being rejected');
                c.send(message('subscribe', { roomId: ROOM }));
                return c.reply();
            }).then((reply) => {
                assert.equal(reply.method, 'error', 'a rejected client could still subscribe');
                c.close();
            });
        });
    }

    it('accepts a logon when every plugin accepts', () => {
        return connect().then((c) => {
            c.send(logon('welcome'));
            return c.reply().then((reply) => {
                assert.equal(reply.method, 'okay');
                assert.isTrue(isOnline('welcome'));
                c.close();
            });
        });
    });

    it('rejects when a plugin calls back with an error', () => expectRejected('callback_reject', 'Not on the list'));
    it('rejects when a plugin calls back with a string', () => expectRejected('string_reject', 'Banned'));
    it('rejects when a plugin returns a promise that rejects', () => expectRejected('promise_reject', 'Promise said no'));
    it('rejects when a plugin throws', () => expectRejected('throws', 'Plugin crashed'));
    it('rejects when a plugin takes longer than hookTimeout', () => expectRejected('never', 'Logon timed out'));

    it('waits for a plugin that accepts later', () => {
        return connect().then((c) => {
            var sent = Date.now();
            c.send(logon('slow_accept'));
            return c.reply().then((reply) => {
                assert.equal(reply.method, 'okay');
                assert.isAtLeast(Date.now() - sent, 90);
                c.close();
            });
        });
    });

    it('lets a rejected client try again on the same connection', () => {
        return connect().then((c) => {
            c.send(logon('needs_password', { password: 'guess' }));
            return c.reply().then((reply) => {
                assert.equal(reply.data.message, 'Wrong password');
                c.send(logon('needs_password', { password: 'secret' }));
                return c.reply();
            }).then((reply) => {
                assert.equal(reply.method, 'okay');
                assert.isTrue(isOnline('needs_password'));
                c.close();
            });
        });
    });

    it('uses changes a plugin makes to the logon data', () => {
        return connect().then((c) => {
            c.send(logon('token'));
            return c.reply().then((reply) => {
                assert.equal(reply.method, 'okay');
                assert.isTrue(isOnline('renamed_by_token'));
                assert.isFalse(isOnline('token'));
                c.close();
            });
        });
    });

    it('refuses a second logon while the first is still being checked', () => {
        return connect().then((c) => {
            c.send(logon('held'));
            return wait(50).then(() => {
                c.send(logon('held'));
                return c.reply();
            }).then((reply) => {
                assert.equal(reply.data.message, 'Logon already in progress');
                pending.shift()();
                return c.reply();
            }).then((reply) => {
                assert.equal(reply.method, 'okay');
                c.close();
            });
        });
    });

    it('does not log on a client that left while its logon was being checked', () => {
        return connect().then((c) => {
            c.send(logon('held'));
            return wait(50).then(() => {
                c.close();
                return wait(50);
            }).then(() => {
                pending.shift()();
                return wait(50);
            }).then(() => {
                assert.isFalse(isOnline('held'), 'the departed client was logged on');
            });
        });
    });

    it('still calls plugins written for the old interface', () => {
        var userId = 'old_style_check';
        return connect().then((c) => {
            c.send(logon(userId));
            return c.reply().then((reply) => {
                assert.equal(reply.method, 'okay');
                var call = oldStyleCalls.filter((x) => x.userId === userId)[0];
                assert.deepEqual(call, { name: 'logon', userId: userId, hasSocket: true });
                c.close();
            });
        });
    });
});

describe('logon hook configuration', function() {
    it('loads plugins at startup, so a missing one fails early', () => {
        assert.throws(() => new Server(makeConfig(PORT + 1, {
            hookPlugins: { logon: { plugins: ['janus-no-such-plugin'] } }
        })), /janus-no-such-plugin/);
    });

    it('runs with no hookPlugins configured', () => {
        var config = makeConfig(PORT + 1);
        delete config.hookPlugins;
        var server = new Server(config);
        return new Promise((resolve) => server._plugins.run('logon', {}, {}, resolve))
            .then((err) => assert.isNull(err));
    });
});
