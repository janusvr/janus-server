// Departed clients must leave no trace: not in a room, not in the online
// lists. Before this was fixed, WebSocket clients whose connection dropped
// without a close frame stayed in their room forever, and the server's memory
// grew with every such visit.

var net = require('net'),
    chai = require('chai'),
    assert = chai.assert,
    WebSocketClient = require('websocket').client,
    Server = require('../src/Server.js'),
    makeConfig = require('./helpers').makeConfig;

var PORT = 15580;
var ROOM = 'cleanup-room';
var CLIENTS = 50;

function logonMessage(userId, roomId) {
    return JSON.stringify({ method: 'logon', data: { userId: userId, version: 'test', roomId: roomId || ROOM } }) + '\r\n';
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

// Resolves once fn() is true, or rejects after timeoutMs.
function waitFor(fn, timeoutMs) {
    var started = Date.now();
    return new Promise((resolve, reject) => {
        (function tick() {
            if (fn()) return resolve();
            if (Date.now() - started > timeoutMs) return reject(new Error('timed out'));
            setTimeout(tick, 20);
        })();
    });
}

// Opens a raw TCP connection, logs on, waits for the reply, then calls
// leave(socket) to disconnect.
function tcpVisit(userId, leave) {
    return new Promise((resolve, reject) => {
        var socket = net.createConnection({ host: '127.0.0.1', port: PORT }, () => {
            socket.write(logonMessage(userId));
        });
        socket.once('data', () => {
            leave(socket);
            resolve();
        });
        socket.on('error', () => {});
        socket.setTimeout(3000, () => reject(new Error('no reply to logon')));
    });
}

// Opens a WebSocket connection, logs on, waits for the reply, then calls
// leave(connection) to disconnect.
function wsVisit(userId, leave) {
    return new Promise((resolve, reject) => {
        var client = new WebSocketClient();
        client.on('connectFailed', reject);
        client.on('connect', (connection) => {
            connection.on('error', () => {});
            connection.once('message', () => {
                leave(connection);
                resolve();
            });
            connection.sendUTF(logonMessage(userId));
        });
        client.connect('ws://127.0.0.1:' + PORT + '/');
    });
}

describe('session cleanup', function() {
    this.timeout(10000);
    var server;

    before((done) => {
        server = new Server(makeConfig(PORT));
        server.start(done);
    });

    after((done) => {
        server.close(() => done());
    });

    function sessionsInRoom() {
        var room = server._rooms[ROOM];
        return room ? room._sessions.size() : 0;
    }

    function assertNothingLeft() {
        return waitFor(() => sessionsInRoom() === 0, 2000).then(() => {
            assert.equal(sessionsInRoom(), 0, 'sessions left in the room');
            assert.equal(server._sessions.size(), 0, 'sessions left on the server');
            assert.deepEqual(Object.keys(server._userList), [], 'users left online');
        });
    }

    it('forgets raw TCP clients that disconnect', () => {
        var visits = [];
        for (var i = 0; i < CLIENTS; i++) visits.push(tcpVisit('tcp' + i, (s) => s.destroy()));
        return Promise.all(visits).then(assertNothingLeft);
    });

    it('forgets WebSocket clients that close cleanly', () => {
        var visits = [];
        for (var i = 0; i < CLIENTS; i++) visits.push(wsVisit('wsclose' + i, (c) => c.close()));
        return Promise.all(visits).then(assertNothingLeft);
    });

    it('forgets WebSocket clients whose connection drops without a close frame', () => {
        var visits = [];
        for (var i = 0; i < CLIENTS; i++) visits.push(wsVisit('wsdrop' + i, (c) => c.socket.destroy()));
        return Promise.all(visits).then(assertNothingLeft);
    });

    it('tells the room when a user disconnects', () => {
        return new Promise((resolve, reject) => {
            var watcher = net.createConnection({ host: '127.0.0.1', port: PORT }, () => {
                watcher.write(logonMessage('watcher'));
            });
            var buffer = '';
            watcher.on('data', (d) => {
                buffer += d;
                if (buffer.indexOf('"user_disconnected"') !== -1 && buffer.indexOf('"leaver"') !== -1) {
                    watcher.destroy();
                    resolve();
                }
            });
            watcher.on('error', reject);
            wait(200)
                .then(() => wsVisit('leaver', (c) => c.socket.destroy()))
                .catch(reject);
        }).then(assertNothingLeft);
    });
});

describe('idle timeout', function() {
    this.timeout(10000);
    var server;

    before((done) => {
        server = new Server(makeConfig(PORT + 1, { socketTimeout: 300 }));
        server.start(done);
    });

    after((done) => {
        server.close(() => done());
    });

    it('drops a client that goes quiet, and forgets its session', () => {
        return new Promise((resolve, reject) => {
            var socket = net.createConnection({ host: '127.0.0.1', port: PORT + 1 }, () => {
                socket.write(JSON.stringify({ method: 'logon', data: { userId: 'quiet', version: 'test', roomId: ROOM } }) + '\r\n');
            });
            socket.resume(); // read the server's replies, or the close is never seen
            socket.on('close', resolve);
            socket.on('error', () => {});
            setTimeout(() => reject(new Error('server never dropped the quiet client')), 3000);
        }).then(() => waitFor(() => Object.keys(server._userList).length === 0, 1000));
    });
});

describe('party mode', function() {
    this.timeout(10000);
    var server;

    before((done) => {
        server = new Server(makeConfig(PORT + 2));
        server.start(done);
    });

    after((done) => {
        server.close(() => done());
    });

    it('lists a user whose room URL is empty', () => {
        return new Promise((resolve, reject) => {
            var socket = net.createConnection({ host: '127.0.0.1', port: PORT + 2 }, () => {
                socket.resume();
                socket.write(logonMessage('partier'));
                setTimeout(() => {
                    socket.write(JSON.stringify({ method: 'enter_room', data: { roomId: ROOM, partyMode: true, roomUrl: '' } }) + '\r\n');
                }, 100);
                setTimeout(() => {
                    try {
                        var entry = server._partyList.partier;
                        assert.isObject(entry, 'partier is not in the party list');
                        assert.equal(entry.roomId, ROOM);
                        assert.equal(entry.roomUrl, '');
                        socket.destroy();
                        resolve();
                    } catch (e) {
                        socket.destroy();
                        reject(e);
                    }
                }, 300);
            });
            socket.on('error', () => {});
        });
    });
});
