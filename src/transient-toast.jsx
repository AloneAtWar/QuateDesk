import { useEffect, useState } from 'react';
import { AlertCircle, Check, Info } from 'lucide-react';
export { accountRefreshFeedback } from './refresh-feedback';

export function useTransientToast() {
  const [toast, setToast] = useState(null);
  useEffect(() => {
    if (!toast) return;
    const timer = setTimeout(() => setToast(null), 3000);
    return () => clearTimeout(timer);
  }, [toast]);
  return [toast, setToast];
}

export function TransientToast({ toast }) {
  if (!toast) return null;
  const tone = toast.tone || (toast.ok ? 'ok' : 'fail');
  return <div key={toast.id} className={`toast ${tone}`} role="status" aria-live="polite" aria-atomic="true">
    {tone === 'info' ? <Info size={16} aria-hidden="true" /> : tone === 'ok' ? <Check size={16} aria-hidden="true" /> : <AlertCircle size={16} aria-hidden="true" />}
    <span>{toast.message}</span>
  </div>;
}
