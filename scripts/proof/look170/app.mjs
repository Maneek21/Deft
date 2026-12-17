// Installs the small made-up App from app-package.mjs the way an owner does: stage, review, turn on. Nothing
// outside this machine is asked. Its private records are left out: they need the App's own running service.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export async function installApp({ nadia, step }) {
  const vars = {};
  const here = fileURLToPath(new URL('.', import.meta.url));
  await step('app: install', async () => {
    const pkg = execFileSync('docker', ['run', '--rm', '-v', `${here}:/look:ro`, '--entrypoint', 'node', `look170:${process.env.BEFORE}`, '/look/app-package.mjs'], { encoding: 'utf8', maxBuffer: 8e6 });
    const { app } = await nadia.post('/api/apps/stage', JSON.parse(pkg));
    const at = `/api/app-runtime-review/${app.id}`;
    const { review_request } = await nadia.get(`${at}/context?app_version_id=${app.version_id}`);
    const { review_digest } = await nadia.post(`${at}/review`, review_request);
    await nadia.post(`${at}/activate`, { ...review_request, expected_review_digest: review_digest, accept_host_policy: true });
    Object.assign(vars, { app: app.id, installation: app.id, experience: 'main' });
  });
  return vars;
}
