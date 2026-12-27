// The navigation, in the order people work.
export type Module = { path: string; label: string; group: string; icon: string };

export const MODULES: Module[] = [
  { path: '/', label: 'Home', group: 'Overview', icon: '◧' },
  { path: '/agent', label: 'AI Agent', group: 'Overview', icon: '✦' },
  { path: '/studio/design', label: 'Poster Studio', group: 'Create', icon: '◩' },
  { path: '/studio/video', label: 'Video Studio', group: 'Create', icon: '▶' },
  { path: '/assets', label: 'Media Library', group: 'Create', icon: '▤' },
  { path: '/calendar', label: 'Calendar', group: 'Publish', icon: '▦' },
  { path: '/approvals', label: 'Approvals', group: 'Publish', icon: '✓' },
  { path: '/strategist', label: 'AI Strategist', group: 'Advertise', icon: '◎' },
  { path: '/meta', label: 'Meta Ads Manager', group: 'Advertise', icon: '◈' },
  { path: '/campaigns', label: 'Campaigns', group: 'Advertise', icon: '▲' },
  { path: '/analytics', label: 'Analytics', group: 'Advertise', icon: '▥' },
  { path: '/businesses', label: 'Businesses & Clients', group: 'Clients', icon: '▣' },
  { path: '/products', label: 'Products & Services', group: 'Clients', icon: '◫' },
  { path: '/activity', label: 'Activity Log', group: 'Workspace', icon: '☰' },
  { path: '/integrations', label: 'Integrations', group: 'Workspace', icon: '⇄' },
  { path: '/settings', label: 'Settings', group: 'Workspace', icon: '⚙' },
];
