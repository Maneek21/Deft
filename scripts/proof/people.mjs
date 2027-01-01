// The made-up company and people of the proof run. Nothing here names a real
// company, product or person. Emails use the reserved .example domain.
// Avatars are drawn here as SVG (original work, CC0) and rendered to PNG in the
// browser before upload; no photos, no faces of real people.

export const company = {
  name: 'Quillmoss',
  domain: 'quillmoss.example',
  product: 'Beacon',
  pitch: 'API uptime and latency monitoring for small dev teams',
  project: { name: 'Beacon 2.0 launch', prefix: 'BCN' },
};

// One password for every made-up person: CI-only, never used anywhere real.
export const PASSWORD = 'Quillmoss-proof-only-2026!';

export const people = {
  nadia: {
    key: 'nadia', name: 'Nadia Okafor', email: 'nadia@quillmoss.example', role: 'owner',
    title: 'Founder and CEO', timezone: 'Europe/London', theme: 'dark',
    ai: 'Claude Desktop over personal MCP', palette: ['#0f766e', '#99f6e4'], motif: 'arc',
  },
  kai: {
    key: 'kai', name: 'Kai Moreno', email: 'kai@quillmoss.example', role: 'admin',
    title: 'Staff engineer', timezone: 'America/Mexico_City', theme: 'light',
    ai: 'Claude Code as the agent employee Forge', palette: ['#1d4ed8', '#bfdbfe'], motif: 'grid',
  },
  mei: {
    key: 'mei', name: 'Mei Lin Zhang', email: 'meilin@quillmoss.example', role: 'member',
    title: 'Product designer', timezone: 'Asia/Singapore', theme: 'light',
    ai: 'ChatGPT over MCP OAuth', palette: ['#b45309', '#fde68a'], motif: 'dots',
  },
  jonah: {
    key: 'jonah', name: 'Jonah Becker', email: 'jonah@quillmoss.example', role: 'member',
    title: 'Growth and operations', timezone: 'America/New_York', theme: 'light',
    ai: 'Defty in chat, mostly from his phone', palette: ['#7c3aed', '#ddd6fe'], motif: 'wave',
  },
  aria: {
    key: 'aria', name: 'Aria Costa', email: 'aria@studio-costa.example', role: 'guest',
    title: 'Contract copywriter', timezone: 'Europe/Lisbon', theme: 'light',
    ai: 'none', palette: ['#be123c', '#fecdd3'], motif: 'arc',
  },
};

export const agents = {
  forge: { key: 'forge', name: 'Forge', owner: 'kai', description: 'Kai\'s coding agent. Picks up engineering tasks, opens branches, reports progress.', client: 'scripted MCP client (stands in for Claude Code)' },
  scout: { key: 'scout', name: 'Scout', owner: 'mei', description: 'Research agent. Reads competitor notes and pricing data and writes summaries.', client: 'scripted MCP client (stands in for a ChatGPT-based agent)' },
};

const initials = (name) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();

// A square, illustrated avatar: a coloured field, one geometric motif, initials.
export function avatarSvg(person, size = 256) {
  const [deep, light] = person.palette;
  const s = size;
  const motifs = {
    arc: `<circle cx="${s * 0.82}" cy="${s * 0.18}" r="${s * 0.42}" fill="${light}" opacity=".35"/><circle cx="${s * 0.1}" cy="${s * 0.95}" r="${s * 0.3}" fill="${light}" opacity=".25"/>`,
    grid: Array.from({ length: 5 }, (_, i) => `<rect x="${s * 0.62 + (i % 2) * s * 0.12}" y="${s * 0.08 + i * s * 0.1}" width="${s * 0.08}" height="${s * 0.06}" rx="${s * 0.015}" fill="${light}" opacity=".4"/>`).join(''),
    dots: Array.from({ length: 9 }, (_, i) => `<circle cx="${s * (0.62 + (i % 3) * 0.12)}" cy="${s * (0.14 + Math.floor(i / 3) * 0.12)}" r="${s * 0.035}" fill="${light}" opacity=".45"/>`).join(''),
    wave: `<path d="M0 ${s * 0.78} C ${s * 0.25} ${s * 0.62}, ${s * 0.5} ${s * 0.94}, ${s} ${s * 0.74} L ${s} ${s} L 0 ${s} Z" fill="${light}" opacity=".3"/>`,
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${s}" height="${s}" viewBox="0 0 ${s} ${s}">`
    + `<rect width="${s}" height="${s}" fill="${deep}"/>${motifs[person.motif] ?? ''}`
    + `<text x="50%" y="54%" text-anchor="middle" dominant-baseline="middle" font-family="Inter, Segoe UI, Helvetica, Arial, sans-serif" font-weight="700" font-size="${s * 0.36}" fill="#ffffff" letter-spacing="-2">${initials(person.name)}</text></svg>`;
}

export const AVATAR_LICENCE = 'Original SVG drawn for the proof run, dedicated to the public domain (CC0 1.0).';
