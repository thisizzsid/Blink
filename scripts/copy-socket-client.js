const fs = require('fs');
const path = require('path');

const socketIoEntry = require.resolve('socket.io');
const clientFile = path.join(path.dirname(socketIoEntry), '..', 'client-dist', 'socket.io.min.js');
const outputFile = path.join(__dirname, '..', 'public', 'socket.io-client.js');

fs.copyFileSync(clientFile, outputFile);
