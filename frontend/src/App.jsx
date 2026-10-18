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
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [selectedModel, setSelectedModel] = useState('Neura Intelligence');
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
        if (response.status === 401) {
          handleLogout();
          return null;
        }
        if (!response.ok) throw new Error('Unable to load conversations');
        return response.json();
      })
      .then((chats) => {
        if (cancelled || !Array.isArray(chats)) return;
        setChatHistory(chats.map((chat) => ({
          id: chat.chatId,
          title: chat.title,
          messages: chat.messages || [],
          timestamp: chat.updatedAt || chat.createdAt
        })));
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
    }).catch((error) => console.error('Failed to save conversation:', error));
  }, [currentUser]);

  // Debounce saves while an answer streams; this preserves chats on refresh
  // without sending a database update for every streamed word.
  useEffect(() => {
    if (!currentUser?.token || chatHistory.length === 0) return;
    clearTimeout(chatSaveTimeoutRef.current);
    chatSaveTimeoutRef.current = setTimeout(() => {
      chatHistory.forEach(syncChatToDatabase);
    }, 500);
    return () => clearTimeout(chatSaveTimeoutRef.current);
  }, [chatHistory, currentUser, syncChatToDatabase]);

  const activeChat = chatHistory.find(c => c.id === activeChatId);
  const currentMessages = activeChat ? activeChat.messages : [];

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
        messages: [userMsg, aiMsg],
        timestamp: new Date()
      };
      setChatHistory(prev => [newChat, ...prev]);
      setActiveChatId(targetChatId);
    } else {
      setChatHistory(prev =>
        prev.map(chat =>
          chat.id === targetChatId
            ? { ...chat, messages: [...chat.messages, userMsg, aiMsg] }
            : chat
        )
      );
    }

    setIsLoading(true);
    setEditingText('');
    abortControllerRef.current = new AbortController();

    let streamSuccess = false;

    try {
      // 1. Try Streaming SSE Endpoint
      const response = await fetch(`${API_BASE_URL}/api/chat/stream`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text, sessionId: targetChatId, attachments }),
        signal: abortControllerRef.current.signal,
      });

      if (response.ok && response.body) {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let fullContent = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;

          const chunk = decoder.decode(value, { stream: true });
          const lines = chunk.split('\n');

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              try {
                const data = JSON.parse(line.slice(6));
                if (data.chunk) {
                  fullContent += data.chunk;
                  streamSuccess = true;
                  setChatHistory(prev =>
                    prev.map(chat =>
                      chat.id === targetChatId
                        ? {
                            ...chat,
                            messages: chat.messages.map(msg =>
                              msg.id === aiMsgId ? { ...msg, content: fullContent } : msg
                            )
                          }
                        : chat
                    )
                  );
                }
                if (data.done) {
                  setChatHistory(prev =>
                    prev.map(chat =>
                      chat.id === targetChatId
                        ? {
                            ...chat,
                            messages: chat.messages.map(msg =>
                              msg.id === aiMsgId ? { ...msg, isStreaming: false } : msg
                            )
                          }
                        : chat
                    )
                  );
                }
              } catch (e) {
                // Ignore chunk parse error
              }
            }
          }
        }
      }
    } catch (error) {
      if (error.name === 'AbortError') {
        setIsLoading(false);
        return;
      }
      console.warn('Streaming failed, trying REST fallback...', error);
    }

    // 2. Fallback REST Endpoint if streaming didn't produce content
    if (!streamSuccess) {
      try {
        const restRes = await fetch(`${API_BASE_URL}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: text, sessionId: targetChatId, attachments }),
          signal: abortControllerRef.current.signal,
        });

        const data = await restRes.json();
        if (data.reply) {
          setChatHistory(prev =>
            prev.map(chat =>
              chat.id === targetChatId
                ? {
                    ...chat,
                    messages: chat.messages.map(msg =>
                      msg.id === aiMsgId ? { ...msg, content: data.reply, isStreaming: false } : msg
                    )
                  }
                : chat
            )
          );
        } else {
          throw new Error('No reply from server');
        }
      } catch (fallbackError) {
        if (fallbackError.name !== 'AbortError') {
          console.error('Fallback Error:', fallbackError);
          setChatHistory(prev =>
            prev.map(chat =>
              chat.id === targetChatId
                ? {
                    ...chat,
                    messages: chat.messages.map(msg =>
                      msg.id === aiMsgId
                        ? { ...msg, content: 'Unable to connect to AI server. Please refresh the page.', isStreaming: false }
                        : msg
                    )
                  }
                : chat
            )
          );
        }
      }
    }

    setIsLoading(false);
  }, [isLoading, activeChatId]);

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
  }, [activeChatId, showToast]);

  const handleNewChat = useCallback(() => {
    setActiveChatId(null);
    setEditingText('');
    showToast('Ready for a new conversation');
    if (window.innerWidth <= 900) {
      setSidebarOpen(false);
    }
  }, [showToast]);

  const selectChat = useCallback((chatId) => {
    setActiveChatId(chatId);
    setEditingText('');
    if (window.innerWidth <= 900) {
      setSidebarOpen(false);
    }
  }, []);

  const deleteChat = useCallback((chatId) => {
    setChatHistory(prev => prev.filter(c => c.id !== chatId));
    if (activeChatId === chatId) {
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


  const selectModel = useCallback((modelName) => {
    setSelectedModel(modelName);
    setModelDropdownOpen(false);
    showToast(`Active model changed to: ${modelName}`);
  }, [showToast]);

  const copyConversationLink = useCallback(async () => {
    const url = new URL(window.location.href);
    url.search = '';
    window.history.replaceState({}, '', url);

    try {
      await navigator.clipboard.writeText(url.toString());
      showToast('Dashboard link copied');
    } catch {
      showToast('Could not copy the link. Please copy it from the address bar.');
    }
  }, [showToast]);

  const conversationTitle = activeChat ? activeChat.title : 'New Conversation';

  if (!currentUser) return <AuthPage onLogin={handleLogin} />;

  return (
    <div className="app">
      <div className="ambient-glow"></div>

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

            <div className="model-selector-pill" onClick={() => setModelDropdownOpen(!modelDropdownOpen)}>
              <span className="model-dot"></span>
              <span>{selectedModel}</span>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="m6 9 6 6 6-6"/>
              </svg>

              {modelDropdownOpen && (
                <div className="model-dropdown-menu" onClick={(e) => e.stopPropagation()}>
                  <div
                    className={`model-opt-item ${selectedModel === 'Neura Intelligence' ? 'selected' : ''}`}
                    onClick={() => selectModel('Neura Intelligence')}
                  >
                    <svg className="model-opt-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#4F46E5" strokeWidth="2">
                      <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/>
                    </svg>
                    <div>
                      <div className="model-opt-name">Neura Intelligence</div>
                      <div className="model-opt-desc">Default • Sub-second multi-modal reasoning</div>
                    </div>
                  </div>

                  <div
                    className={`model-opt-item ${selectedModel === 'GPT-4o Vision' ? 'selected' : ''}`}
                    onClick={() => selectModel('GPT-4o Vision')}
                  >
                    <svg className="model-opt-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#10B981" strokeWidth="2">
                      <circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>
                    </svg>
                    <div>
                      <div className="model-opt-name">GPT-4o Vision</div>
                      <div className="model-opt-desc">Complex logic & long document synthesis</div>
                    </div>
                  </div>

                  <div
                    className={`model-opt-item ${selectedModel === 'Gemini 1.5 Pro' ? 'selected' : ''}`}
                    onClick={() => selectModel('Gemini 1.5 Pro')}
                  >
                    <svg className="model-opt-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#3B82F6" strokeWidth="2">
                      <polygon points="12 2 2 7 12 12 22 7 12 2"/><polygon points="2 17 12 22 22 17 12 12 2 17"/><polygon points="2 12 12 17 22 12 12 7 2 12"/>
                    </svg>
                    <div>
                      <div className="model-opt-name">Gemini 1.5 Pro</div>
                      <div className="model-opt-desc">Extreme context & research synthesis</div>
                    </div>
                  </div>

                  <div
                    className={`model-opt-item ${selectedModel === 'Claude 3.5 Sonnet' ? 'selected' : ''}`}
                    onClick={() => selectModel('Claude 3.5 Sonnet')}
                  >
                    <svg className="model-opt-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#D97706" strokeWidth="2">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>
                    </svg>
                    <div>
                      <div className="model-opt-name">Claude 3.5 Sonnet</div>
                      <div className="model-opt-desc">Coding excellence & natural nuances</div>
                    </div>
                  </div>

                  <div
                    className={`model-opt-item ${selectedModel === 'Local Model (Llama 3)' ? 'selected' : ''}`}
                    onClick={() => selectModel('Local Model (Llama 3)')}
                  >
                    <svg className="model-opt-icon" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#64748B" strokeWidth="2">
                      <rect width="20" height="14" x="2" y="5" rx="2"/><line x1="2" x2="22" y1="10" y2="10"/>
                    </svg>
                    <div>
                      <div className="model-opt-name">Local Model (Llama 3)</div>
                      <div className="model-opt-desc">Zero telemetry • Air-gapped compliance</div>
                    </div>
                  </div>
                </div>
              )}
            </div>

            <div className="conversation-title-badge">
              <span style={{ color: 'var(--text-muted)', fontSize: '13px' }}>/</span>
              <span className="conversation-title">{conversationTitle}</span>
            </div>
          </div>

          <div className="top-nav-right">
            <button
              className="action-pill-btn"
              onClick={copyConversationLink}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><polyline points="16 6 12 2 8 6"/><line x1="12" y1="2" x2="12" y2="15"/>
              </svg>
              <span>Share</span>
            </button>

            <button
              className="icon-btn"
              onClick={() => showToast('Conversation export menu')}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>
              </svg>
            </button>
          </div>
        </header>

        <ChatWindow
          messages={currentMessages}
          isLoading={isLoading}
          onEditUserMessage={handleEditUserMessage}
          showToast={showToast}
          userName={currentUser?.name}
        />

        <InputBar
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
