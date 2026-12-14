import axios from 'axios';
import { auth } from './firebase';

const rawBaseUrl = import.meta.env.VITE_API_BASE_URL;

if (!rawBaseUrl) {
  throw new Error('Missing VITE_API_BASE_URL. Set it in apps/web/.env.local.');
}

export const apiClient = axios.create({
  baseURL: rawBaseUrl.replace(/\/+$/, ''),
  timeout: 15_000,
});

apiClient.interceptors.request.use(async (config) => {
  const token = await auth.currentUser?.getIdToken();
  if (token) {
    config.headers.Authorization = `Bearer ${token}`;
  }
  return config;
});
