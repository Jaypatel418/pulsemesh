const { io } = require('socket.io-client');

const token = process.env.TEST_TOKEN || '';
const socket = io('http://localhost:5001', {
  auth: { token },
  transports: ['websocket', 'polling'],
});

socket.on('connect', () => {
  console.log('Connected to server with socket id:', socket.id);
});

socket.on('connect_error', (err) => {
  console.error('Socket connection error:', err.message);
});

socket.on('ping-result', (data) => {
  console.log('Received live ping:', data);
});
