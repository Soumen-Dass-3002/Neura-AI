import React, { useState, useRef, useEffect } from 'react';
import './InputBar.css';

function InputBar({ autoFocus, mode, onSend, isLoading, onStopGenerating, initialText = '', showToast }) {
  const [text, setText] = useState(initialText);
  const [attachedFile, setAttachedFile] = useState(null);
  const [isReadingFile, setIsReadingFile] = useState(false);
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);

  useEffect(() => {
    if (initialText) {
      setText(initialText);
      textareaRef.current?.focus();
    }
  }, [initialText]);

  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = Math.min(textareaRef.current.scrollHeight, 180) + 'px';
    }
  }, [text]);

  const readMediaFile = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = String(reader.result || '');
      const base64 = dataUrl.includes(',') ? dataUrl.split(',')[1] : '';
      if (!base64) return reject(new Error('The media file could not be read.'));
      resolve(base64);
    };
    reader.onerror = () => reject(new Error('The media file could not be read.'));
    reader.readAsDataURL(file);
  });

  const handleFileSelect = async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    if (file.size > 10 * 1024 * 1024) {
      showToast('File too large (max 10MB)');
      return;
    }

    if (file.type.startsWith('image/')) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) return showToast('Choose JPEG, PNG or WebP');
      try {
        setIsReadingFile(true);
        const data = await readMediaFile(file);
        setAttachedFile({
          name: file.name,
          size: (file.size / 1024).toFixed(1) + ' KB',
          type: 'image',
          mimeType: file.type,
          data,
          previewUrl: URL.createObjectURL(file)
        });
        showToast(`Attached: ${file.name}`);
      } catch (err) {
        console.error('Media attachment failed:', err);
        showToast('Failed to read this media file.');
      } finally {
        setIsReadingFile(false);
      }
      return;
    }

    if (!/\.(txt|md|json|js|jsx|ts|tsx|py|html|css|csv)$/i.test(file.name)) {
      return showToast('Choose an image or text file');
    }
    const reader = new FileReader();
    reader.onload = (event) => {
      setAttachedFile({
        name: file.name,
        size: (file.size / 1024).toFixed(1) + ' KB',
        type: 'text',
        content: event.target.result
      });
      showToast(`Attached: ${file.name}`);
    };
    reader.readAsText(file);
  };

  const removeAttachedFile = () => {
    if (attachedFile?.previewUrl) URL.revokeObjectURL(attachedFile.previewUrl);
    setAttachedFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  };

  const handleAction = () => {
    if (isLoading) {
      onStopGenerating();
    } else {
      const userText = text.trim();

      if (!userText && !attachedFile) return;
      if (attachedFile?.data && mode !== 'moderate') return showToast('Choose Qwen 3.8 27B for images');

      // Build the raw message string sent to the AI (not shown in UI)
      let aiMessage = userText;
      if (attachedFile) {
        const fileContentStr = typeof attachedFile.content === 'string'
          ? (attachedFile.content.length > 5000 ? attachedFile.content.slice(0, 5000) + '\n[Truncated]' : attachedFile.content)
          : '[Attached File Content]';

        aiMessage = `${userText}\n\n📁 [Document: ${attachedFile.name}]\n\`\`\`\n${fileContentStr}\n\`\`\``.trim();
      }

      if (attachedFile?.data) {
        aiMessage = userText || `Please analyze the attached ${attachedFile.type}.`;
      }

      // Send to parent: the AI message text + file metadata for display
      const attachmentPayload = attachedFile?.data
        ? [{ mimeType: attachedFile.mimeType, data: attachedFile.data }]
        : [];
      onSend(aiMessage, attachedFile ? { name: attachedFile.name, size: attachedFile.size, type: attachedFile.type } : null, userText, attachmentPayload);

      setText('');
      if (attachedFile?.previewUrl) URL.revokeObjectURL(attachedFile.previewUrl);
      setAttachedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (textareaRef.current) textareaRef.current.style.height = '44px';
    }
  };

  const handleKeyDown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !isReadingFile && !isLoading) {
      e.preventDefault();
      handleAction();
    }
  };

  const canSubmit = (text.trim().length > 0 || attachedFile !== null) && !isLoading && !isReadingFile;

  return (
    <div className="composer-container">
      <div className="composer-box">
        <input
          type="file"
          ref={fileInputRef}
          style={{ display: 'none' }}
          onChange={handleFileSelect}
          accept="image/jpeg,image/png,image/webp,.txt,.md,.json,.js,.jsx,.ts,.tsx,.py,.html,.css,.csv"
        />

        {attachedFile && (
          <div className="attached-file-chip">
            {attachedFile.type === 'image' && attachedFile.previewUrl ? (
              <img src={attachedFile.previewUrl} alt="Attachment preview" className="file-image-preview" />
            ) : attachedFile.type === 'pdf' ? (
              <div className="file-chip-icon pdf-icon">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" fill="#ef4444" stroke="#ef4444" strokeWidth="0"/>
                  <polyline points="14 2 14 8 20 8" stroke="white" strokeWidth="1.5" fill="none"/>
                  <line x1="8" y1="13" x2="16" y2="13" stroke="white" strokeWidth="1.5"/>
                  <line x1="8" y1="17" x2="16" y2="17" stroke="white" strokeWidth="1.5"/>
                </svg>
              </div>
            ) : (
              <div className="file-chip-icon txt-icon">
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" fill="#6366f1" stroke="#6366f1" strokeWidth="0"/>
                  <polyline points="14 2 14 8 20 8" stroke="white" strokeWidth="1.5" fill="none"/>
                </svg>
              </div>
            )}
            <div className="file-chip-info">
              <span className="file-name">{attachedFile.name}</span>
              <span className="file-size">{attachedFile.type === 'pdf' ? 'PDF' : attachedFile.type === 'text' ? 'File' : attachedFile.type[0].toUpperCase() + attachedFile.type.slice(1)} · {attachedFile.size}</span>
            </div>
            <button className="remove-file-btn" onClick={removeAttachedFile} title="Remove file">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>
        )}

        <textarea
          ref={textareaRef}
          autoFocus={autoFocus}
          className="composer-textarea"
          placeholder={isReadingFile ? 'Reading file...' : 'Message Neura AI... (Enter to send, Shift+Enter for newline)'}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={handleKeyDown}
          rows={1}
          disabled={isLoading || isReadingFile}
        />

        <div className="composer-bottom-bar">
          <div className="composer-tools-left">
            <button className="composer-tool-btn" title="Attach file" aria-label="Attach file"
              onClick={() => fileInputRef.current.click()} disabled={isLoading || isReadingFile}>
              <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <path d="M12 4v16M4 12h16"/>
              </svg>
            </button>
          </div>

          <div className="composer-tools-right">
            {isLoading ? (
              <button
                className="send-btn stop-mode active"
                onClick={handleAction}
                title="Stop generating"
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
                  <rect x="5" y="5" width="14" height="14" rx="2" fill="currentColor"/>
                </svg>
              </button>
            ) : (
              <button
                className={`send-btn ${canSubmit ? 'active' : ''}`}
                onClick={handleAction}
                disabled={!canSubmit}
                title="Send message (Enter)"
              >
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="composer-disclaimer">
        Messages and files go to Groq. Avoid sharing sensitive data.
      </div>
    </div>
  );
}

export default InputBar;
