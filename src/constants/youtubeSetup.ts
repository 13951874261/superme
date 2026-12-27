const isLocalDevHost =
  typeof window !== 'undefined' &&
  (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
export const API_BASE = import.meta.env.DEV && isLocalDevHost ? 'http://localhost:3001' : '';

export const YOUTUBE_SETUP_KIT_URL = `${API_BASE}/api/materials/youtube-setup-kit.zip`;

export const YOUTUBE_SETUP_KIT_FILENAME = 'SuperAgent-YouTube一键配置.zip';

export const YOUTUBE_SETUP_GUIDE_URL = '/youtube-setup-guide.html';
