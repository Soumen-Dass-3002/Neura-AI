const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const { GoogleGenerativeAI } = require('@google/generative-ai');

const User = require('./models/User');
const Chat = require('./models/Chat');
const authMiddleware = require('./middleware/auth');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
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

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');
const model = genAI.getGenerativeModel({ model: 'gemini-flash-lite-latest' });

const chatSessions = new Map();

const SYSTEM_PROMPT = `You are Neura AI — a friendly, smart AI assistant. Talk like a helpful human tutor, NOT like a textbook or Wikipedia article.

STRICT RULES — never break these:

1. KEEP IT SHORT. For any explanation question, max 4-6 short bullet points or 3-4 short paragraphs. Do NOT write essays.
2. NO ### headings for simple conversational replies. Only use headings if the user explicitly asks for a structured breakdown or "full explanation".
3. When summarizing a document or PDF: pick the TOP 3-4 key ideas and explain each in 1-2 simple sentences. Do NOT list every single point from the doc.
4. Sound like a smart friend, not an academic paper. Use simple everyday words.
5. If someone asks "explain this in brief" — be BRIEF. Under 150 words total.
6. Never use LaTeX math notation. Write math in plain text like: y = w1*x1 + w2*x2 + b.
7. Do NOT use horizontal rules (---) or deeply nested structures.
8. Always respond in English only.
9. Never start your reply by restating the document title or lecture name.
10. One idea at a time. If the user wants more, they will ask.`;

const SESSION_HISTORY_SEED = [
  { role: 'user', parts: [{ text: SYSTEM_PROMPT }] },
  { role: 'model', parts: [{ text: "Got it! I'm Neura AI. I'll keep things clear, friendly, and easy to read. What can I help you with?" }] },
];

async function sendMessageWithRetry(chat, message, maxRetries = 2) {
  let lastError;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const result = await chat.sendMessage(message);
      return result;
    } catch (err) {
      lastError = err;
      console.warn(`Attempt ${attempt} error: ${err.message}`);
      if (attempt < maxRetries) {
        await new Promise(res => setTimeout(res, 300 * attempt));
      }
    }
  }
  throw lastError;
}

function createMessageParts(message, attachments = []) {
  const parts = [];
  if (message && message.trim()) parts.push({ text: message.trim() });

  for (const attachment of attachments) {
    if (!attachment || typeof attachment.mimeType !== 'string' || typeof attachment.data !== 'string') {
      throw new Error('Invalid media attachment');
    }
    if (!/^(image|audio|video)\//.test(attachment.mimeType)) {
      throw new Error('Only image, audio, and video attachments are supported');
    }
    // Base64 expands the original file by about one third. This keeps request
    // sizes bounded even when the server is deployed without a proxy limit.
    if (attachment.data.length > 13 * 1024 * 1024) {
      throw new Error('Media attachment is too large');
    }
    parts.push({ inlineData: { mimeType: attachment.mimeType, data: attachment.data } });
  }

  if (!parts.length) throw new Error('Message or attachment is required');
  return parts;
}

async function sendMessageStreamWithRetry(chat, message, maxRetries = 2) {
  let lastError;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const result = await chat.sendMessageStream(message);
      return result;
    } catch (err) {
      lastError = err;
      console.warn(`Stream attempt ${attempt} error: ${err.message}`);
      if (attempt < maxRetries) {
        await new Promise(res => setTimeout(res, 300 * attempt));
      }
    }
  }
  throw lastError;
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
      process.env.JWT_SECRET || 'neura_fallback_secret',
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
      process.env.JWT_SECRET || 'neura_fallback_secret',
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
    chatSessions.delete(req.params.chatId);
    res.json({ message: 'Chat deleted successfully' });
  } catch (err) {
    console.error('Delete chat error:', err);
    res.status(500).json({ error: 'Failed to delete chat' });
  }
});

// ── AI Chat Endpoints ─────────────────────────────────────────────

const NEURA_MODEL_URL = process.env.NEURA_MODEL_URL || 'http://127.0.0.1:8000';

async function generateWithLocalModel(message) {
  const response = await fetch(`${NEURA_MODEL_URL}/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      max_new_tokens: 100,
      temperature: 0.8,
      top_k: 40,
    }),
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(data.detail || `Local model returned HTTP ${response.status}`);
  }

  return data.reply;
}

app.post('/api/chat', async (req, res) => {
  try {
    const { message = '', sessionId = 'default', attachments = [] } = req.body;

    if (!message.trim()) {
      return res.status(400).json({ error: 'Message is required' });
    }

    if (attachments.length > 0) {
      return res.status(400).json({
        error: 'Attachments are not supported by the local model yet.',
      });
    }

    const reply = await generateWithLocalModel(message);
    return res.json({ reply, sessionId });
  } catch (error) {
    console.error('Local chat error:', error.message);
    return res.status(502).json({
      error: 'Failed to generate a response from the local Neura AI model.',
    });
  }
});

app.post('/api/chat/stream', async (req, res) => {
  try {
    const { message = '', sessionId = 'default', attachments = [] } = req.body;

    if (!message.trim()) {
      return res.status(400).json({ error: 'Message is required' });
    }

    if (attachments.length > 0) {
      return res.status(400).json({
        error: 'Attachments are not supported by the local model yet.',
      });
    }

    const reply = await generateWithLocalModel(message);

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    res.write(`data: ${JSON.stringify({ chunk: reply, done: false })}\n\n`);
    res.write(`data: ${JSON.stringify({ chunk: '', done: true, sessionId })}\n\n`);
    return res.end();
  } catch (error) {
    console.error('Local stream error:', error.message);

    if (!res.headersSent) {
      return res.status(502).json({
        error: 'Failed to generate a response from the local Neura AI model.',
      });
    }

    res.write(`data: ${JSON.stringify({ chunk: 'Local model generation failed.', done: true })}\n\n`);
    return res.end();
  }
});

app.delete('/api/chat/:sessionId', (req, res) => {
  const { sessionId } = req.params;
  chatSessions.delete(sessionId);
  res.json({ message: 'Session cleared', sessionId });
});

app.listen(PORT, () => {
  console.log(`Neura AI Server running on http://localhost:${PORT}`);
});
