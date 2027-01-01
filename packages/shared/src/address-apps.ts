// Apps at their own address: each runs on a server of its own beside Deft, and
// Deft shows it in a frame. This file holds the list of those Deft knows, and
// decides which address one may have.

/** What the lines for the server are filled in with. */
export type AddressAppStart = {
  /** Deft's own address, and the address of its API when that is another one. */
  deft: string;
  api: string | null;
  /** The address the app will have. */
  origin: string;
  /** The id of the workspace it is for. */
  workspace: string;
};

export type AddressApp = {
  id: string;
  name: string;
  about: string;
  /** The app's own guide. `start.guide` is the part of it for a server. */
  guide: string;
  icon: 'mail';
  start: {
    guide: string;
    /** What to type on the server. It only adds to the file with the settings: somebody may have set it up before, and of two lines for one setting the last one counts. */
    lines: (at: AddressAppStart) => string[];
    /** What to type there when the app runs already and gets another address. */
    move: (at: Pick<AddressAppStart, 'origin'>) => string[];
    /** What to type there to see the key of its data. */
    key: string;
  };
};

export const EMAIL_VERSION = '0.3.0';
const EMAIL_GUIDE = 'https://github.com/Maneek21/deft-email/blob/main/mail/README.md';

export const ADDRESS_APPS: readonly AddressApp[] = [
  {
    id: 'email',
    name: 'Email',
    about: 'Preview. Your inbox next to your work, on a server of your own.',
    guide: EMAIL_GUIDE,
    icon: 'mail',
    start: {
      guide: `${EMAIL_GUIDE}#for-whoever-runs-it-for-a-team`,
      lines: ({ deft, api, origin, workspace }) => [
        `git clone -c advice.detachedHead=false --branch mail-v${EMAIL_VERSION} https://github.com/Maneek21/deft-email`,
        'cd deft-email/mail',
        `echo DEFT_URL=${deft} >> .env`,
        ...(api ? [`echo DEFT_API_URL=${api} >> .env`] : []),
        `echo DEFT_EMAIL_URL=${origin} >> .env`,
        `echo DEFT_EMAIL_WORKSPACE=${workspace} >> .env`,
        'docker compose up -d --wait',
      ],
      move: ({ origin }) => ['cd deft-email/mail', `echo DEFT_EMAIL_URL=${origin} >> .env`, 'docker compose up -d --wait'],
      key: 'docker compose exec email cat /key/master.key',
    },
  },
];

export const addressApp = (id: string): AddressApp | undefined => ADDRESS_APPS.find((app) => app.id === id);

/** `http://localhost:…` or `http://127.0.0.1:…`: only the computer itself can open it. */
export function isThisComputer(address: string): boolean {
  try {
    const url = new URL(address);
    return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

/** Letters, digits and hyphens, with single dots between: no wildcard, no sign that ends a word of a page policy, no IPv6 number. */
const plainName = (host: string) => host.split('.').every((part) => /^[a-z0-9-]+$/.test(part) && !part.startsWith('-') && !part.endsWith('-'));

export type AppAddress = { ok: true; origin: string } | { ok: false; error: string };

/**
 * The address a person typed for an app, or why it cannot be one, said so that they know what to do. `local`: Deft can
 * only be opened on this one computer, so the app may be there too. `taken`: the origins Deft itself answers at.
 */
export function readAppAddress(text: string, { local, taken }: { local: boolean; taken: readonly string[] }): AppAddress {
  const no = (error: string): AppAddress => ({ ok: false, error });
  let url: URL;
  try { url = new URL(text); } catch { return no('This is not an address. Write it like https://app.team.example.'); }
  if (url.protocol !== 'https:' && !(local && isThisComputer(url.origin))) return no(local ? 'The address has to begin with http://127.0.0.1: and a number, or with https://.' : 'The address has to begin with https://.');
  if (!plainName(url.hostname)) return no('Use a name made of letters, digits, hyphens and single dots, like https://app.team.example.');
  if (url.href !== `${url.origin}/`) return no(`Write only the address itself, with nothing before or after the name: ${url.origin}`);
  if (taken.includes(url.origin)) return no('This is an address of Deft itself. The app needs a name of its own, like https://app.team.example.');
  return { ok: true, origin: url.origin };
}

/** Whether `origin` may stand in a frame of Deft: exactly an address as it is saved, and not one of this computer. */
export function isFrameOrigin(origin: string): boolean {
  const read = readAppAddress(origin, { local: false, taken: [] });
  return read.ok && read.origin === origin;
}
