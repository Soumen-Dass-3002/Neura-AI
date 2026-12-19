// Render serves static files only. Vercel and local Vite proxy /api.
const renderFrontend = 'neura-the-ai-chatbot-1.onrender.com';
const renderBackend = 'https://neura-the-ai-chatbot-2.onrender.com';
const configured = import.meta.env.VITE_API_URL?.trim().replace(/\/+$/, '') || '';

export const API_BASE_URL = window.location.hostname === renderFrontend
  ? renderBackend
  : /^https?:\/\//i.test(configured) || /^\/(?!\/)/.test(configured) ? configured : '';

export async function readApiJson(response) {
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('Neura could not reach the account service. Please try again shortly.');
  }
  return response.json();
}
