import React, { useEffect, useRef, useState } from 'react';

const models = [
  { id: 'easy', name: 'GPT-OSS 20B', detail: 'Quick answers and everyday writing', icon: 'M14 2 4 14h7l-1 8 10-12h-7z' },
  { id: 'moderate', name: 'Qwen 3.8 27B', detail: 'Images, code and text', icon: 'M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z M3 17l5-5 4 4 4-5 5 6 M8 8h.1' },
  { id: 'deep', name: 'GPT-OSS 120B', detail: 'Complex problems and analysis', icon: 'M12 3 2 8l10 5 10-5z M2 12l10 5 10-5 M2 16l10 5 10-5' }
];

function ModelIcon({ model }) {
  return <span className={'model-symbol model-' + model.id}>
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true">
      <path d={model.icon} />
    </svg>
  </span>;
}

export default function ModelPicker({ value, onChange }) {
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const trigger = useRef(null);
  const options = useRef([]);
  const selected = models.find(m => m.id === value) || models[0];

  useEffect(() => {
    if (!open) return;
    const dismiss = event => {
      if (!root.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => document.removeEventListener('pointerdown', dismiss);
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current.focus();
  }

  function navigate(event) {
    if (event.key === 'Escape' && open) return close();
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const current = options.current.indexOf(event.target);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? models.length - 1 :
      current < 0 ? models.indexOf(selected) :
      (current + (event.key === 'ArrowDown' ? 1 : -1) + models.length) % models.length;
    setOpen(true);
    requestAnimationFrame(() => options.current[next]?.focus());
  }

  return <div className="model-picker" ref={root} onKeyDown={navigate}
    onBlur={event => { if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
    <button className="model-trigger" ref={trigger} onClick={() => setOpen(!open)}
      aria-expanded={open} aria-controls={open ? 'model-options' : undefined} aria-label={'Switch model, ' + selected.name}>
      <ModelIcon model={selected} />
      {selected.name}
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="m3 6 5 5 5-5"/>
      </svg>
    </button>
    {open && <div className="model-options" id="model-options" role="group" aria-label="Choose model">
      <div className="picker-label">Choose model</div>
      {models.map((model, i) => <button key={model.id} ref={el => { options.current[i] = el; }}
        aria-pressed={selected.id === model.id} onClick={() => { onChange(model.id); close(); }}>
        <ModelIcon model={model} />
        <span>{model.name}<small>{model.detail}</small></span>
        {model.id === selected.id && <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="#5146dd" strokeWidth="2" aria-hidden="true">
          <path d="m3 10 5 5 9-10"/>
        </svg>}
      </button>)}
    </div>}
  </div>;
}
