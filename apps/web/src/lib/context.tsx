import { createContext, useContext, useEffect, useState } from 'react';
import type { LiveClient } from './live';

export const LiveContext = createContext<LiveClient | null>(null);

export function useLive(): LiveClient {
  const c = useContext(LiveContext);
  if (!c) throw new Error('LiveContext missing');
  return c;
}

export function useLiveStatus(): LiveClient['status'] {
  const live = useLive();
  const [s, setS] = useState(live.status);
  useEffect(() => live.onStatus(setS), [live]);
  return s;
}
