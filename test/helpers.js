// A minimal server config for tests: no TLS, no Redis, no plugins, so the
// suite runs on a fresh clone without certificates or a local config.js.
function makeConfig(port, overrides) {
    return Object.assign({
        port: port,
        ssl: null,
        socketTimeout: 60000,
        multiprocess: { enabled: false },
        redis: null,
        authMode: 'none',
        hookPlugins: {
            logon: { plugins: [] },
            enter_room: { plugins: [] }
        },
        methodPlugins: {},
        intervalPlugins: []
    }, overrides || {});
}

module.exports = { makeConfig };
