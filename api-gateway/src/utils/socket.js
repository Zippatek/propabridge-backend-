const socketIo = require('socket.io');

let io;

const initSocket = (server) => {
    io = socketIo(server, {
        cors: {
            origin: "*", // Adjust this in production
            methods: ["GET", "POST", "PATCH"]
        }
    });

    io.on('connection', (socket) => {
        console.log(`New client connected: ${socket.id}`);

        // Simple auth check could be added here
        socket.on('join_admin', (data) => {
            // In a real scenario, you'd verify data.token via Firebase here
            console.log(`Socket ${socket.id} joined admin room`);
            socket.join('admin_dashboard');
        });

        socket.on('disconnect', () => {
            console.log(`Client disconnected: ${socket.id}`);
        });
    });

    return io;
};

const emitFraudAlert = (alertData) => {
    if (io) {
        io.to('admin_dashboard').emit('new_fraud_alert', alertData);
    }
};

module.exports = { initSocket, emitFraudAlert };
