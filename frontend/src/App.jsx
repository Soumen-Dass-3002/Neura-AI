import ModelPicker from './components/ModelPicker';
import { API_BASE_URL } from './api';
import React, { useState, useCallback, useEffect, useRef } from 'react';
import Sidebar from './components/Sidebar';
import ChatWindow from './components/ChatWindow';
import InputBar from './components/InputBar';
import { loadChats, saveChat, removeChat } from './guestHistory';

function preference(key, fallback) {
  try { return localStorage.getItem(key) || fallback; } catch { return fallback; }
}

function App() {
  const [newChatId, setNewChatId] = useState(0);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [selectedModel, setSelectedModel] = useState(() => preference('neura_mode', 'easy'));
  const [toastText, setToastText] = useState('');
  const [toastShow, setToastShow] = useState(false);
  const [editingText, setEditingText] = useState('');
  const [storageError, setStorageError] = useState(false);
  const [chatHistory, setChatHistory] = useState([]);
  const [activeChatId, setActiveChatId] = useState(null);

  const abortControllerRef = useRef(null);
  const toastTimeoutRef = useRef(null);
  const saved = useRef(new Map());

  useEffect(() => {
    let cancelled = false;
    loadChats().then(rows => {
      if (cancelled) return;
      setChatHistory(prev => [...prev, ...rows.filter(row => !prev.some(c => c.id === row.id))]
        .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp)));
    }).catch(() => setStorageError(true));
    return () => { cancelled = true; };
  }, []);

  const showToast = useCallback((msg) => {
    setToastText(msg);
    setToastShow(true);
    if (toastTimeoutRef.current) clearTimeout(toastTimeoutRef.current);
    toastTimeoutRef.current = setTimeout(() => {
      setToastShow(false);
    }, 2600);
  }, []);

  // Save immediately on send, then once more when the answer completes.
  useEffect(() => {
    for (const chat of chatHistory) {
      if (!chat.dirty) continue;
      const last = chat.messages.at(-1);
      const revision = last?.isStreaming ? last.id : chat.messages;
      if (saved.current.get(chat.id) === revision) continue;
      saved.current.set(chat.id, revision);
      saveChat(chat).catch(() => setStorageError(true));
    }
  }, [chatHistory]);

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
      targetChatId = crypto.randomUUID();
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
            ? { ...chat, timestamp: new Date(), dirty: true, messages: [...chat.messages, userMsg, aiMsg] }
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
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: text, model: selectedModel, history, attachments }),
        signal: controller.signal
      });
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
  }, [isLoading, activeChatId, currentMessages, selectedModel]);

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
    setNewChatId(id => id + 1);
    showToast('New conversation started');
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
    saved.current.delete(chatId);
    removeChat(chatId).then(() => showToast('Conversation deleted')).catch(() => {
      setStorageError(true);
      showToast('Could not delete from this browser');
    });
  }, [activeChatId, isLoading, stopGenerating, showToast]);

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
        storageError={storageError}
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

            <ModelPicker value={selectedModel} onChange={model => {
              setSelectedModel(model);
              try { localStorage.setItem('neura_mode', model); } catch { setStorageError(true); }
            }} />
          </div>
          {activeChat && <span className="chat-heading">{activeChat.title}</span>}
          <button className="start-conversation" onClick={handleNewChat} title="New Conversation" aria-label="New Conversation">
            <svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="1.8" fill="none" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M13 4H6a3 3 0 0 0-3 3v11a3 3 0 0 0 3 3h11a3 3 0 0 0 3-3v-7M17 4l3 3M9 15l1-4 9-9 3 3-9 9z"/>
            </svg>
            <span>New Conversation</span>
          </button>
        </header>

        {storageError && <div role="alert">Browser storage unavailable. Chat changes may not be saved.</div>}
        <ChatWindow
          messages={currentMessages || []}
          isLoading={isLoading}
          onEditUserMessage={handleEditUserMessage}
          showToast={showToast}
        />

        <InputBar key={activeChatId || `new-${newChatId}`}
          autoFocus={!activeChatId && newChatId > 0}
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
