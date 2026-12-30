var Session = require('./Session');

function Plugins(server) {
    this._hooks = {};
    this._intervals = [];
    this._server = server;

    this.intervalLoad();
    this.methodLoad();
    this.hookLoad();
}

// Loads every configured hook plugin now, so a missing one stops the server
// at startup instead of failing a client's logon later.
Plugins.prototype.hookLoad = function() {
    Object.keys(this._server.config.hookPlugins || {}).forEach(this.getHook, this);
};

Plugins.prototype.intervalLoad = function() {
    var plugins = this._server.config.intervalPlugins;

    for(var p in plugins) {
        var file = plugins[p].plugin;
        var plugin = require(file);
        var interval = new plugin(this._server);

        this._intervals[p] = setInterval(function() { interval.call(this._server); }, (plugins[p].interval * 1000)); 
    }
}

Plugins.prototype.methodLoad = function() {
    var plugins = this._server.config.methodPlugins;

    for(var method in plugins) {
        var file = plugins[method].plugin;
        var plugin = require(file); 
        Session.validMethods.push(method);
        Session.prototype[method] = plugin.call;
    }
}

// The plugins configured for a hook, loaded on first use. An entry in
// config.hookPlugins[name].plugins is a module name to require, or the plugin
// itself: an object with a call() method, or a function.
Plugins.prototype.getHook = function(name) {
    if (this._hooks[name] === undefined) {
        var hookConfig = (this._server.config.hookPlugins || {})[name];
        var entries = (hookConfig && hookConfig.plugins) || [];
        this._hooks[name] = entries.map(function(entry) {
            var plugin = (typeof entry === 'string') ? require(entry) : entry;
            if (typeof plugin === 'function') plugin = { call: plugin };
            if (!plugin || typeof plugin.call !== 'function')
                throw new Error('Hook plugin for "' + name + '" has no call() method: ' + entry);
            return plugin;
        });
    }
    return this._hooks[name];
};

// Runs the plugins for a hook one after another, then calls
// done(err). A plugin is called as plugin.call(name, session, data, callback).
// It can:
//   - take the callback (four parameters) and call it with an error to
//     reject, or with nothing to accept;
//   - return a promise, which rejects to reject;
//   - return nothing, as older plugins do: it is not waited for.
// An error's message is what the client is told. A plugin that neither calls
// back nor settles within config.hookTimeout ms (default 10000) rejects.
Plugins.prototype.run = function(name, session, data, done) {
    var plugins = this.getHook(name);
    var timeoutMs = (this._server.config.hookTimeout === undefined) ? 10000 : this._server.config.hookTimeout;

    function next(idx) {
        if (idx === plugins.length) return done(null);
        var plugin = plugins[idx];
        var settled = false;
        var timer = null;

        function finish(err) {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            if (err) return done(err);
            next(idx + 1);
        }

        var waits = plugin.call.length >= 4;
        var result;
        try {
            result = plugin.call(name, session, data, waits ? function(err) { finish(err); } : undefined);
        } catch (e) {
            return finish(e);
        }

        if (result && typeof result.then === 'function') {
            waits = true;
            result.then(function() { finish(null); }, function(err) { finish(err || new Error('Rejected')); });
        }
        if (!waits) return finish(null);
        if (timeoutMs > 0) {
            timer = setTimeout(function() {
                var err = new Error('Logon timed out');
                err.hookTimeout = true;
                finish(err);
            }, timeoutMs);
        }
    }

    next(0);
};

// Older name for run(), without waiting for the result.
Plugins.prototype.call = function(name, session, data) {
    this.run(name, session, data, function() {});
};

module.exports = Plugins;
