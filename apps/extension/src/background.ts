/**
 * Service worker: the only part of the extension that holds the API key and talks to the backend.
 * It pulls pending alerts on an alarm, shows them, then acknowledges them.
 */
import type { CreateMonitorInput, MonitorDto } from '@pulse/shared';
import { call, getConnection, type Connection } from './client';

const ALARM = 'pulse-poll';

// The key must not be readable from content scripts running next to page code.
void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });

const ensureAlarm = async () => {
  if (!(await chrome.alarms.get(ALARM))) await chrome.alarms.create(ALARM, { periodInMinutes: 1, delayInMinutes: 0.1 });
};
chrome.runtime.onInstalled.addListener(() => void ensureAlarm());
chrome.runtime.onStartup.addListener(() => void ensureAlarm());

interface Pending {
  deliveryId: string;
  notificationId: string;
  title: string;
  body: string;
  importanceLevel: string;
  changeId: string | null;
}

export async function poll(): Promise<number> {
  const conn = await getConnection();
  if (!conn) return 0;
  try {
    const { items } = await call<{ items: Pending[] }>(conn, '/extension/notifications/pending');
    const shown: string[] = [];
    for (const n of items) {
      // The delivery id doubles as the notification id, so a repeat replaces instead of stacking.
      await chrome.notifications.create(`pulse:${n.changeId ?? ''}:${n.deliveryId}`, {
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/128.png'),
        title: n.title,
        message: n.body,
        priority: n.importanceLevel === 'critical' ? 2 : 0,
        requireInteraction: n.importanceLevel === 'critical',
      });
      shown.push(n.deliveryId);
    }
    if (shown.length) await call(conn, '/extension/notifications/ack', { method: 'POST', body: { deliveryIds: shown } });
    const { unread } = await call<{ unread: number }>(conn, '/notifications?limit=1');
    await chrome.action.setBadgeBackgroundColor({ color: '#6655dd' });
    await chrome.action.setBadgeText({ text: unread ? String(Math.min(unread, 99)) : '' });
    return shown.length;
  } catch (err) {
    console.warn('PULSE: could not fetch alerts', (err as Error).message);
    return 0;
  }
}

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === ALARM) void poll();
});

chrome.notifications.onClicked.addListener((id) => {
  if (!id.startsWith('pulse:')) return;
  void (async () => {
    const conn = await getConnection();
    const changeId = id.split(':')[1];
    if (conn) await chrome.tabs.create({ url: `${conn.dashboardUrl}/app/${changeId ? `changes/${changeId}` : 'notifications'}` });
    await chrome.notifications.clear(id);
  })();
});

export async function startPicker(tabId: number, mode: 'element' | 'full_page') {
  await chrome.scripting.executeScript({ target: { tabId }, func: (m: string) => void ((globalThis as unknown as { __pulseMode: string }).__pulseMode = m), args: [mode] });
  await chrome.scripting.executeScript({ target: { tabId }, files: ['picker.js'] });
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'pick-element' && tab?.id) void startPicker(tab.id, 'element').catch(() => undefined);
});

type Message = { type: 'create'; monitor: CreateMonitorInput } | { type: 'start'; tabId: number; mode: 'element' | 'full_page' } | { type: 'poll' };

chrome.runtime.onMessage.addListener((msg: Message, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  // Our own pages (popup) have an extension URL; anything else is a content script inside a web page.
  const fromPage = !sender.url?.startsWith(chrome.runtime.getURL(''));
  const handle = async () => {
    if (msg.type === 'create') {
      const conn: Connection | null = await getConnection();
      if (!conn) throw new Error('Connect the extension to PULSE first: click its toolbar icon.');
      // A page's content script may only create monitors for the page it is on.
      if (fromPage && sender.tab?.url) msg.monitor.url = sender.tab.url.split('#')[0]!;
      return call<MonitorDto>(conn, '/monitors', { method: 'POST', body: msg.monitor });
    }
    if (fromPage) throw new Error('Not allowed.');
    if (msg.type === 'start') return startPicker(msg.tabId, msg.mode);
    await ensureAlarm();
    return poll();
  };
  handle().then(
    (data) => reply({ ok: true, data }),
    (err: Error) => reply({ ok: false, error: err.message }),
  );
  return true;
});
