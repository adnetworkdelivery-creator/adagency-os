// The platform map. `stage` = build stage that delivers the module; `ready` modules are live.
export type Module = { path: string; label: string; group: string; stage: number; ready?: boolean; icon: string; summary: string };

export const MODULES: Module[] = [
  { path: '/', label: 'Dashboard', group: 'Overview', stage: 1, ready: true, icon: '◧', summary: 'Workspace overview, platform readiness and recent activity.' },
  { path: '/agent', label: 'AI Agent', group: 'Overview', stage: 10, ready: true, icon: '✦', summary: 'One instruction in: a strategy, copy, audiences and placements from your saved business data, with editable posters and a video ad built by the studios. It then prepares the Meta campaign draft for your approval.' },

  { path: '/businesses', label: 'Businesses & Clients', group: 'Clients', stage: 2, ready: true, icon: '▣', summary: 'Each business with its own logo, colours, fonts, information, products, preferences and connected ad accounts — strictly separated.' },
  { path: '/products', label: 'Products & Services', group: 'Clients', stage: 2, ready: true, icon: '◫', summary: 'Product catalogue with prices, offers and photos, reused by every creative and campaign.' },

  { path: '/studio/design', label: 'Graphic Design Studio', group: 'Creative Studio', stage: 3, ready: true, icon: '◩', summary: 'Layer-based poster and ad editor with brand-aware AI layouts, editable text, price tags, one-click adaptation to every social and web placement, and high-resolution export.' },
  { path: '/studio/video', label: 'Video Studio', group: 'Creative Studio', stage: 6, ready: true, icon: '▶', summary: 'AI auto-edit turns raw clips into several styled ad versions cut to the beat; every version opens in the multi-track timeline editor, with local voiceovers, automatic subtitles and sound-effect suggestions, adapts to every placement (Reels, Stories, TikTok, Shorts, feed, web) with safe-zone checks, and renders to MP4 with FFmpeg.' },
  { path: '/assets', label: 'Media Library', group: 'Creative Studio', stage: 5, ready: true, icon: '▤', summary: 'Raw video clips, product demos, testimonials, music, voice recordings and sound effects per business, with previews and scene detection.' },

  { path: '/strategist', label: 'AI Strategist', group: 'Marketing', stage: 10, ready: true, icon: '◎', summary: 'Your AI marketing team — researcher, audience strategist, copywriter, creative director and campaign strategist — planning from your data, with plans clearly separated from actual results.' },
  { path: '/meta', label: 'Meta Ads Manager', group: 'Marketing', stage: 11, ready: true, icon: '◈', summary: 'Official Meta Marketing API: each business connects its own ad accounts, Pages and Instagram accounts (or the client authorises through an invite link); actual campaigns, ad sets, ads, budgets and results read live from Meta.' },
  { path: '/campaigns', label: 'Campaigns', group: 'Marketing', stage: 12, ready: true, icon: '▲', summary: 'Campaigns prepared from strategies and the studios\' creatives: objective, audience with Meta interests, placements, budget and schedule, copy and creatives, with a preview and validation against the linked ad account before submission.' },
  { path: '/calendar', label: 'Calendar', group: 'Marketing', stage: 14, ready: true, icon: '▦', summary: 'Facebook and Instagram posts made from your designs: caption, date and time, approval, and what was published.' },
  { path: '/approvals', label: 'Approvals', group: 'Marketing', stage: 12, ready: true, icon: '✓', summary: 'Server-enforced approval of every post, campaign, budget, targeting, pause or delete action — only the exact approved change runs.' },
  { path: '/analytics', label: 'Analytics', group: 'Marketing', stage: 13, ready: true, icon: '▥', summary: 'Actual spend, reach, impressions, clicks, CTR, CPC, CPM, conversions and ROAS synced from Meta: daily history, campaign, ad set and creative comparisons, findings (weak and strong ads, creative fatigue, budget efficiency, audiences) with one-click approval requests, an optional AI analyst, CSV and a printable client report.' },

  { path: '/activity', label: 'Activity Log', group: 'Workspace', stage: 1, ready: true, icon: '☰', summary: 'Audit trail of every significant action in this workspace.' },
  { path: '/integrations', label: 'Integrations', group: 'Workspace', stage: 1, ready: true, icon: '⇄', summary: 'Status of rendering, AI and Meta connections.' },
  { path: '/settings', label: 'Settings', group: 'Workspace', stage: 1, ready: true, icon: '⚙', summary: 'Workspace details, members and roles.' },
];
