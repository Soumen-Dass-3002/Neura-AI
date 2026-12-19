const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');

const User = require('./models/User');
const Chat = require('./models/Chat');
const authMiddleware = require('./middleware/auth');

dotenv.config({ path: require('node:path').join(__dirname, '.env') });
if (!process.env.JWT_SECRET) {
  console.warn('Set JWT_SECRET to keep logins valid after a restart.');
  process.env.JWT_SECRET = require('node:crypto').randomBytes(32).toString('hex');
}

const app = express();
const PORT = process.env.PORT || 5000;

if (process.env.RENDER) app.set('trust proxy', 1);
const limitChat = require('./middleware/guestLimit')();
app.use(cors());
app.post(['/api/chat', '/api/chat/stream'], limitChat);
// Inline media is sent as base64; the normal Express default is too small for it.
app.use(express.json({ limit: '15mb' }));

// MongoDB Connection
let databaseReady = false;
let databaseError = null;

if (process.env.MONGODB_URI) {
  mongoose.connect(process.env.MONGODB_URI)
    .then(() => {
      databaseReady = true;
      console.log('Successfully connected to MongoDB Atlas.');
    })
    .catch((err) => {
      databaseError = err;
      console.error('MongoDB connection error:', err);
    });
} else {
  console.warn('MONGODB_URI not found in environment variables.');
}

function requireDatabase(req, res, next) {
  if (databaseReady) return next();
  return res.status(503).json({
    error: databaseError
      ? 'Database connection is unavailable. Please try again shortly.'
      : 'Database is not configured. Please add MONGODB_URI to the server environment.'
  });
}

// ── Health Check ───────────────────────────────────────────────────
app.get('/api/health', (req, res) => {
  res.status(databaseReady ? 200 : 503).json({
    status: databaseReady ? 'ok' : 'degraded',
    database: databaseReady ? 'connected' : 'unavailable',
    message: databaseReady ? 'Neura AI Service is operational.' : 'Database connection is unavailable.'
  });
});

// ── Authentication Endpoints ───────────────────────────────────────

// 1. Signup
app.post('/api/auth/signup', requireDatabase, async (req, res) => {
  try {
    const { name, email, password } = req.body;
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

    if (!name?.trim() || !normalizedEmail || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required' });
    }
    if (!/^\S+@\S+\.\S+$/.test(normalizedEmail)) {
      return res.status(400).json({ error: 'Please enter a valid email address' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Password must be at least 6 characters' });
    }

    const existingUser = await User.findOne({ email: normalizedEmail });
    if (existingUser) {
      return res.status(400).json({ error: 'User with this email already exists' });
    }

    const newUser = new User({ name: name.trim(), email: normalizedEmail, password });
    await newUser.save();

    const token = jwt.sign(
      { userId: newUser._id, email: newUser.email, name: newUser.name },
      process.env.JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.status(201).json({
      message: 'Account created successfully',
      token,
      user: { id: newUser._id, name: newUser.name, email: newUser.email }
    });
  } catch (err) {
    console.error('Signup error:', err);
    if (err?.code === 11000) {
      return res.status(409).json({ error: 'User with this email already exists' });
    }
    if (err?.name === 'ValidationError') {
      return res.status(400).json({ error: Object.values(err.errors)[0]?.message || 'Please check the form fields' });
    }
    res.status(500).json({ error: 'Server error during signup' });
  }
});

// 2. Login
app.post('/api/auth/login', requireDatabase, async (req, res) => {
  try {
    const { email, password } = req.body;
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';

    if (!normalizedEmail || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const user = await User.findOne({ email: normalizedEmail });
    if (!user) {
      return res.status(400).json({ error: 'Invalid email or password' });
    }

    const isMatch = await user.comparePassword(password);
    if (!isMatch) {
      return res.status(400).json({ error: 'Invalid email or password' });
    }

    const token = jwt.sign(
      { userId: user._id, email: user.email, name: user.name },
      process.env.JWT_SECRET,
      { expiresIn: '30d' }
    );

    res.json({
      message: 'Logged in successfully',
      token,
      user: { id: user._id, name: user.name, email: user.email }
    });
  } catch (err) {
    console.error('Login error:', err);
    res.status(500).json({ error: 'Server error during login' });
  }
});

// ── User Private Chat Persistence Endpoints ────────────────────────

// Fetch all chats for logged in user
app.get('/api/chats', requireDatabase, authMiddleware, async (req, res) => {
  try {
    const chats = await Chat.find({ user: req.user.userId }).sort({ updatedAt: -1 });
    res.json(chats);
  } catch (err) {
    console.error('Fetch chats error:', err);
    res.status(500).json({ error: 'Failed to fetch chats' });
  }
});

// Save or Update a chat for logged in user
app.post('/api/chats', requireDatabase, authMiddleware, async (req, res) => {
  try {
    const { chatId, title, messages } = req.body;

    if (!chatId) {
      return res.status(400).json({ error: 'chatId is required' });
    }

    let chat = await Chat.findOne({ chatId, user: req.user.userId });

    if (chat) {
      chat.title = title || chat.title;
      chat.messages = messages;
      await chat.save();
    } else {
      chat = new Chat({
        chatId,
        user: req.user.userId,
        title: title || 'New Conversation',
        messages
      });
      await chat.save();
    }

    res.json(chat);
  } catch (err) {
    console.error('Save chat error:', err);
    res.status(500).json({ error: 'Failed to save chat' });
  }
});

// Delete a chat for logged in user
app.delete('/api/chats/:chatId', requireDatabase, authMiddleware, async (req, res) => {
  try {
    await Chat.deleteOne({ chatId: req.params.chatId, user: req.user.userId });
    res.json({ message: 'Chat deleted successfully' });
  } catch (err) {
    console.error('Delete chat error:', err);
    res.status(500).json({ error: 'Failed to delete chat' });
  }
});

// ── AI Chat Endpoints ─────────────────────────────────────────────

const { chat, modes } = require('./groq');

app.get('/api/model-health', (req, res) => {
  const configured = Boolean(process.env.GROQ_API_KEY);
  res.status(configured ? 200 : 503).json({ configured, modes });
});
app.post('/api/chat', chat);
app.post('/api/chat/stream', chat);

app.listen(PORT, process.env.HOST || undefined, () => {
  console.log(`Neura AI Server running on http://localhost:${PORT}`);
});
