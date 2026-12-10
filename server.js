/* ============================================================
   WALKIE//NET — signaling server
   Express (static files) + Socket.IO (room & WebRTC signaling)
   ============================================================ */
'use strict';

const path = require('path');
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const MAX_PER_ROOM = 8;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

app.get('/healthz', (req, res) => res.json({ ok: true, rooms: rooms.size }));

// Optional TURN config — set TURN_URL / TURN_USER / TURN_CRED env vars
// to help peers behind strict NATs/firewalls.
app.get('/ice-config', (req, res) => {
  const ice = [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
  ];
  if (process.env.TURN_URL) {
    ice.push({
      urls: process.env.TURN_URL,
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_CRED || '',
    });
  }
  res.json({ iceServers: ice });
});

const server = http.createServer(app);
const io = new Server(server);

/** rooms: Map<roomId, { id, name, max, members: Map<socketId,{name}> }> */
const rooms = new Map();

const rid = () => {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let id;
  do {
    id = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
  } while (rooms.has(id));
  return id;
};

const roomList = () =>
  [...rooms.values()].map((r) => ({ id: r.id, name: r.name, count: r.members.size, max: r.max }));

const emitRooms = () => io.emit('rooms', roomList());

function leaveCurrent(socket, notify = true) {
  const roomId = socket.data.roomId;
  if (!roomId) return;
  const room = rooms.get(roomId);
  delete socket.data.roomId;
  if (!room) return;
  room.members.delete(socket.id);
  if (room.members.size === 0) {
    rooms.delete(roomId);
  } else if (notify) {
    socket.to(roomId).emit('peer-left', { id: socket.id });
  }
  emitRooms();
}

io.on('connection', (socket) => {
  console.log(`[+] ${socket.id} connected`);
  socket.emit('rooms', roomList());

  socket.on('create-room', ({ name = '', userName = '' } = {}, cb) => {
    leaveCurrent(socket, false);
    const id = rid();
    const roomName = String(name || '').trim().slice(0, 24) || `CHANNEL ${id}`;
    const uname = String(userName || '').trim().slice(0, 16).toUpperCase() || 'GUEST';
    rooms.set(id, {
      id,
      name: roomName,
      max: MAX_PER_ROOM,
      members: new Map([[socket.id, { name: uname }]]),
    });
    socket.join(id);
    socket.data.roomId = id;
    socket.data.userName = uname;
    console.log(`[=] room ${id} "${roomName}" created by ${uname}`);
    if (cb) cb({ ok: true, roomId: id, roomName, members: [{ id: socket.id, name: uname }] });
    emitRooms();
  });

  socket.on('join-room', ({ roomId = '', userName = '' } = {}, cb) => {
    const room = rooms.get(roomId);
    const uname = String(userName || '').trim().slice(0, 16).toUpperCase() || 'GUEST';
    if (!room) return cb && cb({ ok: false, error: 'CHANNEL NOT FOUND' });
    if (room.members.size >= room.max) return cb && cb({ ok: false, error: 'CHANNEL FULL' });
    leaveCurrent(socket, false);
    room.members.set(socket.id, { name: uname });
    socket.join(room.id);
    socket.data.roomId = room.id;
    socket.data.userName = uname;
    console.log(`[=] ${uname} joined ${room.id} (${room.members.size}/${room.max})`);
    socket.to(room.id).emit('peer-joined', { id: socket.id, name: uname });
    if (cb) {
      cb({
        ok: true,
        roomId: room.id,
        roomName: room.name,
        members: [...room.members].map(([id, m]) => ({ id, name: m.name })),
      });
    }
    emitRooms();
  });

  // Relays "who is transmitting" so every client can light its LED + play squelch
  socket.on('tx', ({ active } = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    socket.to(roomId).emit('tx', { from: socket.id, active: !!active });
  });

  // WebRTC signaling relay (offer/answer/ICE)
  socket.on('signal', ({ to, data } = {}) => {
    if (!to || !data) return;
    io.to(to).emit('signal', { from: socket.id, data });
  });

  socket.on('leave-room', () => leaveCurrent(socket, true));

  socket.on('disconnect', () => {
    console.log(`[-] ${socket.id} disconnected`);
    leaveCurrent(socket, true);
  });
});

server.listen(PORT, () => {
  console.log(`WALKIE//NET listening on http://localhost:${PORT}`);
});