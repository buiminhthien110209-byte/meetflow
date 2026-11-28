const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const compression = require('compression');

const crypto = require('crypto');
const fs = require('fs');
const { MongoClient } = require('mongodb');

// Đọc file .env nếu có (dành cho môi trường nội bộ)
if (fs.existsSync(path.join(__dirname, '.env'))) {
  try {
    const envContent = fs.readFileSync(path.join(__dirname, '.env'), 'utf8');
    envContent.split('\n').forEach(line => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        const [k, ...v] = trimmed.split('=');
        if (k && v.length) {
          process.env[k.trim()] = v.join('=').trim();
        }
      }
    });
  } catch (err) {}
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  transports: ['websocket'],
  pingTimeout: 30000,
  pingInterval: 15000,
  maxHttpBufferSize: 1e6
});

app.use(compression());

app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '7d',
  etag: true,
  immutable: true
}));
app.use(express.json());

app.get('/favicon.ico', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'favicon.svg'));
});

// =========================================
// MONGODB ATLAS — LƯU TÀI KHOẢN VĨNH VIỄN
// =========================================

const MONGO_URI = (process.env.MONGODB_URI || '').trim();
let usersCollection = null;

async function connectMongoDB() {
  if (!MONGO_URI) {
    console.log('⚠️  MONGODB_URI chưa cấu hình. Tài khoản sẽ bị mất khi server restart.');
    return;
  }
  try {
    const client = new MongoClient(MONGO_URI);
    await client.connect();
    const db = client.db('meetflow');
    usersCollection = db.collection('users');
    
    // Tạo index trên email để tìm kiếm nhanh
    await usersCollection.createIndex({ email: 1 }, { unique: true });
    
    console.log('✅ Đã kết nối MongoDB Atlas — Tài khoản được lưu vĩnh viễn!');
  } catch (err) {
    console.error('❌ Lỗi kết nối MongoDB:', err.message);
    usersCollection = null;
  }
}

// Hàm tìm user (MongoDB hoặc fallback RAM)
let usersRAM = {}; // fallback khi không có MongoDB

async function findUser(email) {
  if (usersCollection) {
    return await usersCollection.findOne({ email });
  }
  return usersRAM[email] || null;
}

async function createUser(userData) {
  if (usersCollection) {
    await usersCollection.insertOne(userData);
  } else {
    usersRAM[userData.email] = userData;
  }
}

async function updateUserLogin(email) {
  if (usersCollection) {
    await usersCollection.updateOne(
      { email },
      { $set: { lastLogin: new Date().toISOString() } }
    );
  } else if (usersRAM[email]) {
    usersRAM[email].lastLogin = new Date().toISOString();
  }
}

// =========================================
// MÃ HÓA MẬT KHẨU AN TOÀN
// =========================================

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, hash) {
  const checkHash = crypto.pbkdf2Sync(password, salt, 10000, 64, 'sha512').toString('hex');
  return checkHash === hash;
}

function isValidGmail(email) {
  return email.endsWith('@gmail.com') && /^[a-zA-Z0-9._%+-]+@gmail\.com$/.test(email);
}

// =========================================
// HỆ THỐNG GỬI MÃ OTP XÁC THỰC EMAIL
// =========================================

// Dùng Google Apps Script làm relay gửi email (miễn phí, gửi đến BẤT KỲ Gmail)
const EMAIL_SCRIPT_URL = (process.env.EMAIL_SCRIPT_URL || '').trim();
const EMAIL_SCRIPT_KEY = (process.env.EMAIL_SCRIPT_KEY || 'meetflow-secret-2024').trim();
const pendingOTPs = new Map(); // email -> { otp, name, password, expiresAt }

function generateOTP() {
  return crypto.randomInt(100000, 999999).toString();
}

// Dọn OTP hết hạn mỗi 2 phút
setInterval(() => {
  const now = Date.now();
  for (const [email, data] of pendingOTPs) {
    if (now > data.expiresAt) pendingOTPs.delete(email);
  }
}, 120000);

// Gửi email OTP qua Google Apps Script (HTTPS — không bị Render block)
async function sendOTPEmail(toEmail, otpCode, userName) {
  if (!EMAIL_SCRIPT_URL) {
    console.log(`⚠️  EMAIL_SCRIPT_URL chưa cấu hình. OTP cho ${toEmail}: ${otpCode}`);
    return true; // Cho phép test khi chưa có URL
  }

  const htmlContent = `
    <div style="font-family:'Segoe UI',Arial,sans-serif;max-width:460px;margin:0 auto;padding:32px 24px;background:#fff;">
      <div style="text-align:center;margin-bottom:28px;">
        <h2 style="margin:0;color:#4f46e5;font-size:22px;">🎓 MeetFlow</h2>
        <p style="margin:4px 0 0;color:#64748b;font-size:13px;">Họp & Học Trực Tuyến</p>
      </div>
      <p style="color:#334155;font-size:15px;margin:0 0 8px;">Xin chào <strong>${userName}</strong>,</p>
      <p style="color:#475569;font-size:14px;margin:0 0 20px;">Mã xác thực để hoàn tất đăng ký tài khoản MeetFlow của bạn:</p>
      <div style="text-align:center;padding:20px;background:linear-gradient(135deg,#eef2ff,#e0e7ff);border-radius:12px;margin-bottom:20px;">
        <span style="font-size:36px;font-weight:800;letter-spacing:8px;color:#4338ca;">${otpCode}</span>
      </div>
      <p style="color:#64748b;font-size:12px;text-align:center;margin:0;">Mã này có hiệu lực trong <strong>5 phút</strong>. Không chia sẻ mã này với bất kỳ ai.</p>
      <hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0 16px;">
      <p style="color:#94a3b8;font-size:11px;text-align:center;">Nếu bạn không yêu cầu mã này, hãy bỏ qua email.</p>
    </div>
  `;

  try {
    // Gửi không kèm Content-Type header để Apps Script nhận body đúng
    const payload = JSON.stringify({
      key: EMAIL_SCRIPT_KEY,
      to: toEmail,
      subject: `${otpCode} — Mã xác thực MeetFlow`,
      html: htmlContent
    });

    const res = await fetch(EMAIL_SCRIPT_URL, {
      method: 'POST',
      body: payload,
      redirect: 'follow'
    });

    // Google Apps Script trả redirect → nếu không lỗi thì email đã gửi
    const text = await res.text();
    console.log(`📧 Apps Script response (${res.status}):`, text.substring(0, 200));
    
    try {
      const data = JSON.parse(text);
      if (data.error) {
        console.error('❌ Lỗi gửi email:', data.error);
        return false;
      }
      console.log(`✅ Đã gửi OTP đến ${toEmail}`);
      return true;
    } catch (e) {
      // Response có thể là HTML từ redirect — email vẫn được gửi
      console.log(`📧 Đã gửi OTP đến ${toEmail} (redirect response)`);
      return true;
    }
  } catch (err) {
    console.error('❌ Lỗi gửi email:', err.message);
    return false;
  }
}

// =========================================
// API: GỬI MÃ OTP ĐỂ XÁC THỰC ĐĂNG KÝ
// =========================================
app.post('/api/auth/send-otp', async (req, res) => {
  try {
    const { email, password, name } = req.body || {};

    if (!email || !password || !name) {
      return res.status(400).json({ error: 'Vui lòng điền đầy đủ Tên, Gmail và Mật khẩu.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanName = name.trim();

    if (!cleanName || cleanName.length < 2) {
      return res.status(400).json({ error: 'Tên hiển thị phải có ít nhất 2 ký tự.' });
    }

    if (!isValidGmail(cleanEmail)) {
      return res.status(400).json({ error: 'Hệ thống chỉ chấp nhận địa chỉ email @gmail.com hợp lệ!' });
    }

    if (password.length < 6) {
      return res.status(400).json({ error: 'Mật khẩu phải có ít nhất 6 ký tự.' });
    }

    // Kiểm tra email đã tồn tại chưa
    const existing = await findUser(cleanEmail);
    if (existing) {
      return res.status(400).json({ error: 'Địa chỉ Gmail này đã được đăng ký. Vui lòng đăng nhập!' });
    }

    // Chống spam: nếu gửi lại quá sớm (< 30 giây)
    const prev = pendingOTPs.get(cleanEmail);
    if (prev && (Date.now() - prev.createdAt) < 30000) {
      const wait = Math.ceil((30000 - (Date.now() - prev.createdAt)) / 1000);
      return res.status(429).json({ error: `Vui lòng chờ ${wait} giây trước khi gửi lại mã.` });
    }

    // Tạo OTP 6 chữ số
    const otp = generateOTP();
    
    // Lưu tạm thông tin đăng ký + OTP (hết hạn sau 5 phút)
    pendingOTPs.set(cleanEmail, {
      otp,
      name: cleanName,
      password,
      expiresAt: Date.now() + 5 * 60 * 1000,
      createdAt: Date.now()
    });

    // Gửi email OTP
    const sent = await sendOTPEmail(cleanEmail, otp, cleanName);
    if (!sent) {
      pendingOTPs.delete(cleanEmail);
      return res.status(500).json({ error: 'Không thể gửi mã xác thực. Vui lòng thử lại sau!' });
    }

    res.json({
      success: true,
      message: `Mã xác thực đã được gửi đến ${cleanEmail}. Vui lòng kiểm tra hộp thư!`
    });
  } catch (error) {
    console.error('Lỗi send-otp:', error);
    res.status(500).json({ error: 'Đã có lỗi xảy ra. Vui lòng thử lại.' });
  }
});

// =========================================
// API: XÁC THỰC OTP VÀ TẠO TÀI KHOẢN
// =========================================
app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body || {};

    if (!email || !otp) {
      return res.status(400).json({ error: 'Vui lòng nhập mã xác thực.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const pending = pendingOTPs.get(cleanEmail);

    if (!pending) {
      return res.status(400).json({ error: 'Mã xác thực đã hết hạn hoặc không tồn tại. Vui lòng gửi lại mã mới!' });
    }

    if (Date.now() > pending.expiresAt) {
      pendingOTPs.delete(cleanEmail);
      return res.status(400).json({ error: 'Mã xác thực đã hết hạn (5 phút). Vui lòng gửi lại mã mới!' });
    }

    if (pending.otp !== otp.trim()) {
      return res.status(400).json({ error: 'Mã xác thực không chính xác. Vui lòng kiểm tra lại!' });
    }

    // OTP đúng → Tạo tài khoản
    const { salt, hash } = hashPassword(pending.password);
    const user = {
      id: uuidv4().substring(0, 10),
      email: cleanEmail,
      name: pending.name,
      salt,
      hash,
      verified: true,
      createdAt: new Date().toISOString(),
      lastLogin: new Date().toISOString()
    };

    await createUser(user);
    pendingOTPs.delete(cleanEmail);

    console.log(`🎉 [ĐĂNG KÝ + XÁC THỰC] ${user.name} (${user.email})`);

    res.json({
      success: true,
      message: 'Xác thực thành công! Tài khoản đã được tạo.',
      user: { id: user.id, email: user.email, name: user.name }
    });
  } catch (error) {
    console.error('Lỗi verify-otp:', error);
    if (error.code === 11000) {
      return res.status(400).json({ error: 'Địa chỉ Gmail này đã được đăng ký!' });
    }
    res.status(500).json({ error: 'Đã có lỗi xảy ra khi tạo tài khoản.' });
  }
});

// =========================================
// API: ĐĂNG KÝ TÀI KHOẢN MỚI (giữ lại cho fallback)
// =========================================
app.post('/api/auth/register', async (req, res) => {
  try {
    const { email, password, name } = req.body || {};

    if (!email || !password || !name) {
      return res.status(400).json({ error: 'Vui lòng điền đầy đủ Tên, Gmail và Mật khẩu.' });
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanName = name.trim();

    if (!cleanName || cleanName.length < 2) {
      return res.status(400).json({ error: 'Tên hiển thị phải có ít nhất 2 ký tự.' });
    }

    if (!isValidGmail(cleanEmail)) {
      return res.status(400).json({ error: 'Hệ thống chỉ chấp nhận địa chỉ email @gmail.com hợp lệ!' });
    }

    if (password.length < 6) {
      return res.status(400).json({ error: 'Mật khẩu phải có ít nhất 6 ký tự.' });
    }

    // Kiểm tra email đã tồn tại chưa
    const existing = await findUser(cleanEmail);
    if (existing) {
      return res.status(400).json({ error: 'Địa chỉ Gmail này đã được đăng ký. Vui lòng đăng nhập!' });
    }

    // Tạo tài khoản mới
    const { salt, hash } = hashPassword(password);
    const user = {
      id: uuidv4().substring(0, 10),
      email: cleanEmail,
      name: cleanName,
      salt,
      hash,
      createdAt: new Date().toISOString(),
      lastLogin: new Date().toISOString()
    };

    await createUser(user);

    console.log(`🎉 [ĐĂNG KÝ TÀI KHOẢN MỚI] ${user.name} (${user.email})`);

    res.json({
      success: true,
      message: 'Đăng ký tài khoản thành công!',
      user: { id: user.id, email: user.email, name: user.name }
    });
  } catch (error) {
    console.error('Lỗi register:', error);
    if (error.code === 11000) {
      return res.status(400).json({ error: 'Địa chỉ Gmail này đã được đăng ký!' });
    }
    res.status(500).json({ error: 'Đã có lỗi xảy ra khi tạo tài khoản.' });
  }
});

// =========================================
// API: ĐĂNG NHẬP BẰNG EMAIL + MẬT KHẨU
// =========================================
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password } = req.body || {};

    if (!email || !password) {
      return res.status(400).json({ error: 'Vui lòng nhập Gmail và Mật khẩu.' });
    }

    const cleanEmail = email.trim().toLowerCase();

    if (!isValidGmail(cleanEmail)) {
      return res.status(400).json({ error: 'Hệ thống chỉ chấp nhận địa chỉ email @gmail.com!' });
    }

    // Tìm tài khoản
    const user = await findUser(cleanEmail);
    if (!user) {
      return res.status(400).json({ error: 'Tài khoản Gmail này chưa được đăng ký. Vui lòng tạo tài khoản mới!' });
    }

    // Kiểm tra mật khẩu
    if (!verifyPassword(password, user.salt, user.hash)) {
      return res.status(400).json({ error: 'Mật khẩu không chính xác. Vui lòng thử lại!' });
    }

    // Cập nhật lần đăng nhập cuối
    await updateUserLogin(cleanEmail);

    console.log(`👋 [ĐĂNG NHẬP THÀNH CÔNG] ${user.name} (${user.email})`);

    res.json({
      success: true,
      message: `Chào mừng ${user.name} quay lại!`,
      user: { id: user.id, email: user.email, name: user.name }
    });
  } catch (error) {
    console.error('Lỗi login:', error);
    res.status(500).json({ error: 'Đã có lỗi xảy ra khi đăng nhập.' });
  }
});

// Quản lý phòng
const rooms = new Map();

// ========== API ==========

// Tạo phòng mới
app.post('/api/room/create', (req, res) => {
  const roomId = uuidv4().substring(0, 8);
  const roomMode = req.body && req.body.roomMode ? req.body.roomMode : 'classroom';
  rooms.set(roomId, { hostSocketId: null, hostUsername: null, roomMode });
  res.json({ roomId, roomMode });
});

// Phục vụ trang phòng họp
app.get('/room/:roomId', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'room.html'));
});

// ========== SOCKET.IO - Signaling Server ==========

io.on('connection', (socket) => {
  console.log(`✅ Kết nối mới: ${socket.id}`);

  // Hàm xử lý khi chủ phòng kết thúc hoặc thoát
  function handleHostLeave(roomId, hostUsername, forced = false) {
    const roomInfo = rooms.get(roomId);
    if (!roomInfo) return;

    const mode = roomInfo.roomMode || 'classroom';

    // Nếu là chế độ Cuộc họp nhóm và chỉ thoát bình thường (không phải bấm Kết thúc tất cả):
    // Cuộc họp vẫn duy trì cho các thành viên còn lại!
    if (mode === 'meeting' && !forced) {
      console.log(`💼 Người tổ chức (${hostUsername}) đã rời cuộc họp ${roomId}. Cuộc họp vẫn tiếp tục.`);
      socket.to(roomId).emit('user-left', {
        userId: socket.id,
        username: hostUsername
      });
      return;
    }

    // Với Lớp học (classroom) hoặc Phỏng vấn (interview) hoặc khi bấm Kết thúc tất cả:
    rooms.delete(roomId);
    
    let endMessage = `Lớp học đã chính thức kết thúc do Giáo viên (${hostUsername}) đóng phòng.`;
    if (mode === 'interview') {
      endMessage = `Buổi phỏng vấn đã hoàn tất bởi Người phỏng vấn (${hostUsername}). Cảm ơn ứng viên đã tham gia!`;
    } else if (mode === 'meeting') {
      endMessage = `Cuộc họp đã được kết thúc cho tất cả thành viên bởi người tổ chức (${hostUsername}).`;
    }

    console.log(`🛑 Phòng ${roomId} [Chế độ: ${mode}] đã đóng bởi (${hostUsername}). Đang giải tán phòng.`);

    io.to(roomId).emit('room-ended', {
      message: endMessage,
      roomMode: mode
    });

    // Rút tất cả socket ra khỏi phòng
    const roomSockets = io.sockets.adapter.rooms.get(roomId);
    if (roomSockets) {
      for (const id of roomSockets) {
        const s = io.sockets.sockets.get(id);
        if (s) {
          s.leave(roomId);
          s.roomId = null;
        }
      }
    }
  }

  // Tham gia phòng
  socket.on('join-room', ({ roomId, username, isCreator, roomMode }) => {
    socket.join(roomId);
    socket.roomId = roomId;
    socket.username = username || 'Ẩn danh';

    let roomInfo = rooms.get(roomId);
    if (!roomInfo) {
      roomInfo = {
        hostSocketId: socket.id,
        hostUsername: socket.username,
        roomMode: roomMode || 'classroom'
      };
      rooms.set(roomId, roomInfo);
      socket.isHost = true;
    } else if (isCreator && (!roomInfo.hostSocketId || !io.sockets.sockets.has(roomInfo.hostSocketId))) {
      roomInfo.hostSocketId = socket.id;
      roomInfo.hostUsername = socket.username;
      if (roomMode) roomInfo.roomMode = roomMode;
      socket.isHost = true;
    } else {
      socket.isHost = (roomInfo.hostSocketId === socket.id);
    }

    socket.roomMode = roomInfo.roomMode || 'classroom';

    // Báo vai trò và chế độ phòng cho người dùng
    socket.emit('role-assignment', {
      isHost: socket.isHost,
      hostUsername: roomInfo.hostUsername,
      roomMode: socket.roomMode
    });

    // Gửi danh sách user đang có trong phòng
    const usersInRoom = [];
    const roomSockets = io.sockets.adapter.rooms.get(roomId);
    if (roomSockets) {
      for (const id of roomSockets) {
        if (id !== socket.id) {
          const s = io.sockets.sockets.get(id);
          if (s) {
            usersInRoom.push({
              userId: id,
              username: s.username || 'Ẩn danh',
              isHost: s.isHost || false,
              roomMode: socket.roomMode
            });
          }
        }
      }
    }
    socket.emit('existing-users', usersInRoom);

    // Thông báo cho người khác trong phòng
    socket.to(roomId).emit('user-joined', {
      userId: socket.id,
      username: socket.username,
      isHost: socket.isHost,
      roomMode: socket.roomMode
    });

    const count = io.sockets.adapter.rooms.get(roomId)?.size || 0;
    console.log(`👤 ${socket.username} [${socket.isHost ? 'Host' : 'Member'}] vào phòng ${roomId} [${socket.roomMode}] (${count} người)`);
  });

  // Chủ phòng chủ động ấn "Kết thúc cuộc họp/lớp học"
  socket.on('end-room', () => {
    if (socket.isHost && socket.roomId) {
      handleHostLeave(socket.roomId, socket.username, true);
    }
  });

  // ---- WebRTC Signaling ----

  socket.on('offer', ({ to, offer }) => {
    io.to(to).emit('offer', {
      from: socket.id,
      offer,
      username: socket.username
    });
  });

  socket.on('answer', ({ to, answer }) => {
    io.to(to).emit('answer', { from: socket.id, answer });
  });

  socket.on('ice-candidate', ({ to, candidate }) => {
    io.to(to).emit('ice-candidate', { from: socket.id, candidate });
  });

  // ---- Chat ----

  socket.on('chat-message', ({ roomId, message }) => {
    io.to(roomId).emit('chat-message', {
      userId: socket.id,
      username: socket.username,
      isHost: socket.isHost,
      roomMode: socket.roomMode,
      message,
      timestamp: new Date().toISOString()
    });
  });

  // ---- Bảng vẽ tương tác (Interactive Whiteboard) ----

  socket.on('whiteboard-draw', ({ roomId, drawData }) => {
    socket.to(roomId).emit('whiteboard-draw', drawData);
  });

  socket.on('whiteboard-clear', ({ roomId }) => {
    socket.to(roomId).emit('whiteboard-clear');
  });

  // ---- Giơ tay phát biểu (Raise Hand) ----

  socket.on('raise-hand', ({ roomId, raised }) => {
    io.to(roomId).emit('user-raise-hand', {
      userId: socket.id,
      username: socket.username,
      raised: !!raised
    });
  });

  // ---- Ngắt kết nối ----

  socket.on('disconnect', () => {
    if (socket.roomId) {
      if (socket.isHost) {
        handleHostLeave(socket.roomId, socket.username, false);
      } else {
        socket.to(socket.roomId).emit('user-left', {
          userId: socket.id,
          username: socket.username
        });
        console.log(`❌ Thành viên ${socket.username} rời phòng ${socket.roomId}`);
      }
    }
  });
});

// ========== Khởi động server ==========

const PORT = process.env.PORT || 3000;

// Kết nối MongoDB trước, sau đó mới khởi động server
connectMongoDB().then(() => {
  server.listen(PORT, () => {
    console.log('');
    console.log('╔══════════════════════════════════════╗');
    console.log('║        🚀 MeetFlow Server            ║');
    console.log(`║   http://localhost:${PORT}              ║`);
    console.log('║   Sẵn sàng nhận kết nối!             ║');
    console.log('╚══════════════════════════════════════╝');
    console.log('');
  });
}).catch(err => {
  console.error('Lỗi khởi động:', err.message);
  // Vẫn khởi động server (fallback RAM) dù MongoDB lỗi
  server.listen(PORT, () => {
    console.log(`⚠️  Server khởi động KHÔNG có MongoDB — port ${PORT}`);
  });
});
