import React, { useState, useCallback, useEffect, useRef } from 'react';
import Sidebar from './components/Sidebar';
import ChatWindow from './components/ChatWindow';
import InputBar from './components/InputBar';
import AuthPage from './components/AuthPage';

const STORAGE_KEY_USER = 'neura_user_v1';
const STORAGE_KEY_SIDEBAR = 'neura_sidebar_open_v1';

// Keep API calls same-origin by default. Vite proxies them locally and Vercel
// rewrites them in production, so local development does not accidentally use
// the production database.
const API_BASE_URL = import.meta.env.VITE_API_URL || '';

function App() {
  const [sidebarOpen, setSidebarOpen] = useState(() => localStorage.getItem(STORAGE_KEY_SIDEBAR) === 'true');
  const [isLoading, setIsLoading] = useState(false);
  const [selectedModel, setSelectedModel] = useState(() => localStorage.getItem('neura_mode') || 'easy');
  const [toastText, setToastText] = useState('');
  const [toastShow, setToastShow] = useState(false);
  const [editingText, setEditingText] = useState('');
  const [currentUser, setCurrentUser] = useState(() => { try { return JSON.parse(localStorage.getItem(STORAGE_KEY_USER) || 'null'); } catch { return null; } });

  const [chatHistory, setChatHistory] = useState([]);
  const [activeChatId, setActiveChatId] = useState(null);

  const abortControllerRef = useRef(null);
  const toastTimeoutRef = useRef(null);
  const chatSaveTimeoutRef = useRef(null);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY_SIDEBAR, String(sidebarOpen));
  }, [sidebarOpen]);

  const handleLogin = useCallback((user) => { setCurrentUser(user); localStorage.setItem(STORAGE_KEY_USER, JSON.stringify(user)); }, []);
  const handleLogout = useCallback(() => { abortControllerRef.current?.abort(); localStorage.removeItem(STORAGE_KEY_USER); setCurrentUser(null); setChatHistory([]); setActiveChatId(null); setIsLoading(false); }, []);

  // Restore this user's previous conversations after a refresh or a new login.
  useEffect(() => {
    if (!currentUser?.token) return;
    let cancelled = false;

    fetch(`${API_BASE_URL}/api/chats`, {
      headers: { Authorization: `Bearer ${currentUser.token}` }
    })
      .then(async (response) => {
        if (cancelled) return null;
        if (response.status === 401) {
          handleLogout();
          return null;
        }
        if (!response.ok) throw new Error('Unable to load conversations');
        return response.json();
      })
      .then((chats) => {
        if (cancelled || !Array.isArray(chats)) return;
        setChatHistory(prev => [...prev, ...chats.filter(chat => !prev.some(c => c.id === chat.chatId)).map((chat) => ({
          id: chat.chatId,
          title: chat.title,
          messages: chat.messages || [],
          timestamp: chat.updatedAt || chat.createdAt
        }))]);
      })
      .catch((error) => console.error('Failed to restore conversations:', error));

    return () => { cancelled = true; };
  }, [currentUser, handleLogout]);

  const showToast = useCallback((msg) => {
    setToastText(msg);
    setToastShow(true);
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    toastTimeoutRef.current = setTimeout(() => {
      setToastShow(false);
    }, 2600);
  }, []);

  const syncChatToDatabase = useCallback((chat) => {
    if (!currentUser?.token) return;
    fetch(`${API_BASE_URL}/api/chats`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${currentUser.token}`
      },
      body: JSON.stringify({ chatId: chat.id, title: chat.title, messages: chat.messages })
    }).then(response => {
      if (!response.ok) showToast('Conversation could not be saved');
    }).catch(() => showToast('Conversation could not be saved'));
  }, [currentUser, showToast]);

  // Debounce saves while an answer streams; this preserves chats on refresh
  // without sending a database update for every streamed word.
  useEffect(() => {
    if (!currentUser?.token || chatHistory.length === 0) return;
    clearTimeout(chatSaveTimeoutRef.current);
    chatSaveTimeoutRef.current = setTimeout(() => {
      const ready = chatHistory.filter(chat => chat.dirty && !chat.messages.some(m => m.isStreaming));
      if (!ready.length) return;
      ready.forEach(syncChatToDatabase);
      setChatHistory(prev => prev.map(chat => ready.includes(chat) ? { ...chat, dirty: false } : chat));
    }, 500);
    return () => clearTimeout(chatSaveTimeoutRef.current);
  }, [chatHistory, currentUser, syncChatToDatabase]);

  const activeChat = chatHistory.find(c => c.id === activeChatId);
  const currentMessages = activeChat?.messages;

  const sendMessage = useCallback(async (text, fileMeta = null, displayText = null, attachments = []) => {
    if ((!text.trim() && attachments.length === 0) || isLoading) return;

    let targetChatId = activeChatId;
    // displayText is the clean user-typed text (without the raw file content appended)
    const userMsg = {
      id: Date.now(),
      role: 'user',
      content: displayText || text,
      fileMeta: fileMeta || null,
      timestamp: new Date()
    };

    const aiMsgId = Date.now() + 1;
    const aiMsg = { id: aiMsgId, role: 'assistant', content: '', timestamp: new Date(), isStreaming: true };

    if (!targetChatId) {
      targetChatId = `chat-${Date.now()}`;
      const firstLine = text.split('\n')[0];
      const title = firstLine.length > 25 ? firstLine.slice(0, 24) + '...' : firstLine;
      const newChat = {
        id: targetChatId,
        title,
        dirty: true,
        messages: [userMsg, aiMsg],
        timestamp: new Date()
      };
      setChatHistory(prev => [newChat, ...prev]);
      setActiveChatId(targetChatId);
    } else {
      setChatHistory(prev =>
        prev.map(chat =>
          chat.id === targetChatId
            ? { ...chat, dirty: true, messages: [...chat.messages, userMsg, aiMsg] }
            : chat
        )
      );
    }

    setIsLoading(true);
    setEditingText('');
    const controller = new AbortController();
    abortControllerRef.current = controller;
    const update = patch => setChatHistory(prev => prev.map(chat =>
      chat.id !== targetChatId ? chat : {
        ...chat, dirty: true,
        messages: chat.messages.map(msg => msg.id === aiMsgId ? { ...msg, ...patch } : msg)
      }
    ));
    let content = '';
    try {
      const history = (currentMessages || []).filter(m => m.content && !m.failed)
        .slice(-20).map(({ role, content }) => ({ role, content }));
      const response = await fetch(API_BASE_URL + '/api/chat/stream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + currentUser.token },
        body: JSON.stringify({ message: text, model: selectedModel, history, attachments }),
        signal: controller.signal
      });
      if (response.status === 401) return handleLogout();
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || (response.status === 413 ? 'Attachment too large.' : 'Chat unavailable. Try again later.'));
      }
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) throw new Error('The connection closed before the answer finished.');
        const lines = (buffer + value).split('\n');
        buffer = lines.pop();
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const data = JSON.parse(line.slice(5));
          if (data.error) throw new Error(data.error);
          if (data.chunk) {
            content += data.chunk;
            update({ content });
          }
          if (data.done) {
            update({ isStreaming: false });
            return;
          }
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        update({ content: [content, error.message].filter(Boolean).join('\n\n'), failed: true, isStreaming: false });
      }
    } finally {
      if (abortControllerRef.current === controller) {
        abortControllerRef.current = null;
        setIsLoading(false);
      }
    }
  }, [isLoading, activeChatId, currentMessages, selectedModel, currentUser, handleLogout]);

  const stopGenerating = useCallback(() => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    setIsLoading(false);
    if (activeChatId) {
      setChatHistory(prev =>
        prev.map(chat =>
          chat.id === activeChatId
            ? {
                ...chat,
                messages: chat.messages
                  .filter(msg => !(msg.role === 'assistant' && msg.content === ''))
                  .map(msg => (msg.isStreaming ? { ...msg, isStreaming: false } : msg))
              }
            : chat
        )
      );
    }
    showToast('Generation stopped');
  }, [activeChatId, showToast]);

  const handleEditUserMessage = useCallback((content, msgId) => {
    if (isLoading) return showToast('Stop generation before editing');
    // Strip file attachment headers if present for clean text editing
    const cleanText = content.split('\n\n📁 [Document:')[0].trim();
    setEditingText(cleanText);

    // Truncate messages in active chat up to the edited message
    if (activeChatId) {
      setChatHistory(prev =>
        prev.map(chat => {
          if (chat.id === activeChatId) {
            const idx = chat.messages.findIndex(m => m.id === msgId);
            return {
              ...chat,
              messages: idx !== -1 ? chat.messages.slice(0, idx) : chat.messages
            };
          }
          return chat;
        })
      );
    }
    showToast('Editing message...');
  }, [activeChatId, showToast, isLoading]);

  const handleNewChat = useCallback(() => {
    if (isLoading) stopGenerating();
    setActiveChatId(null);
    setEditingText('');
    showToast('Ready for a new conversation');
    if (window.innerWidth <= 900) {
      setSidebarOpen(false);
    }
  }, [showToast, isLoading, stopGenerating]);

  const selectChat = useCallback((chatId) => {
    if (isLoading) stopGenerating();
    setActiveChatId(chatId);
    setEditingText('');
    if (window.innerWidth <= 900) {
      setSidebarOpen(false);
    }
  }, [isLoading, stopGenerating]);

  const deleteChat = useCallback((chatId) => {
    setChatHistory(prev => prev.filter(c => c.id !== chatId));
    if (activeChatId === chatId) {
      if (isLoading) stopGenerating();
      setActiveChatId(null);
    }
    if (currentUser?.token) {
      fetch(`${API_BASE_URL}/api/chats/${chatId}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${currentUser.token}` }
      }).catch((error) => console.error('Failed to delete conversation:', error));
    }
    showToast('Conversation deleted');
  }, [activeChatId, currentUser, showToast]);

  const conversationTitle = activeChat ? activeChat.title : 'New Conversation';

  if (!currentUser) return <AuthPage onLogin={handleLogin} />;

  return (
    <div className="app">
      <Sidebar
        isOpen={sidebarOpen}
        onToggle={() => setSidebarOpen(!sidebarOpen)}
        chatHistory={chatHistory}
        activeChat={activeChatId}
        onNewChat={handleNewChat}
        onSelectChat={selectChat}
        onDeleteChat={deleteChat}
        showToast={showToast}
        currentUser={currentUser}
        onLogout={handleLogout}
      />


      <main className="main-workspace">
        <header className="top-navbar">
          <div className="top-nav-left">
            <button
              className="sidebar-toggle-btn"
              onClick={() => setSidebarOpen(!sidebarOpen)}
              title="Toggle Sidebar"
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/>
              </svg>
            </button>

            <select className="model-selector-pill" aria-label="Groq mode" value={selectedModel}
              onChange={event => {
                setSelectedModel(event.target.value);
                localStorage.setItem('neura_mode', event.target.value);
              }}>
              <option value="easy">Easy · GPT-OSS 20B</option>
              <option value="moderate">Moderate · Qwen 3.8 27B</option>
              <option value="deep">Deep Thinking · GPT-OSS 120B</option>
            </select>

            <div className="conversation-title-badge">
              <span style={{ color: 'var(--text-muted)', fontSize: '13px' }}>/</span>
              <span className="conversation-title">{conversationTitle}</span>
            </div>
          </div>

        </header>

        <ChatWindow
          messages={currentMessages || []}
          isLoading={isLoading}
          onEditUserMessage={handleEditUserMessage}
          showToast={showToast}
          userName={currentUser?.name}
        />

        <InputBar key={activeChatId || "new"}
          mode={selectedModel}
          onSend={sendMessage}
          isLoading={isLoading}
          onStopGenerating={stopGenerating}
          initialText={editingText}
          showToast={showToast}
        />
      </main>

      <div className={`toast-pill ${toastShow ? 'show' : ''}`}>
        <svg className="toast-check" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
          <polyline points="20 6 9 17 4 12"/>
        </svg>
        <span>{toastText}</span>
      </div>
    </div>
  );
}

export default App;
