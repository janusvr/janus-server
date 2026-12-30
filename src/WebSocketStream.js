var Stream = require('stream'),
    util = require('util');

function WebSocketStream(driver, socket) {
  Stream.call(this);
  this.destroyed = false;
  this._driver = driver;
  this._socket = socket;
  this.readable = this.writable = true;

  this.localAddress = socket.localAddress;
  this.localPort = socket.localPort;

  this.remoteFamily = socket.remoteFamily;
  this.remoteAddress = socket.remoteAddress;
  this.remotePort = socket.remotePort;
  
  this._driver.on('message', function(message) { 
    this.emit('data', message.data);
  }.bind(this));


  // Report the stream closed exactly once, whether the client sent a
  // WebSocket close frame or the underlying connection simply dropped
  // (sleeping laptops, mobile networks). Without the socket listener, a
  // dropped connection never emitted 'close' and its session was never
  // removed from its rooms.
  var onClose = function() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }.bind(this);
  this._driver.on('close', onClose);
  socket.on('close', onClose);
}

util.inherits(WebSocketStream, Stream);

module.exports = WebSocketStream;

WebSocketStream.prototype.write = function(message) {
  this._driver.text(message);
}
