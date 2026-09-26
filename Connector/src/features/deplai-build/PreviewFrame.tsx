'use client';

import { useEffect, useState } from 'react';
import { previewFramePolicy } from '@/lib/deplai-build/preview-frame';

export function PreviewFrame({ src, title, className }: { src: string; title: string; className?: string }) {
  const [policy, setPolicy] = useState(() => previewFramePolicy(src, 'http://127.0.0.1'));
  useEffect(() => {
    setPolicy(previewFramePolicy(src, window.location.origin));
  }, [src]);
  if (!policy.mount) {
    return <div className={className}>This preview is not embedded because it shares the control origin.</div>;
  }
  return <iframe title={title} src={src} sandbox={policy.sandbox} referrerPolicy="no-referrer" className={className} />;
}
