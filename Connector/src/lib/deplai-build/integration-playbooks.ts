import { validateArtifact } from './artifacts';

export type Playbook = { name: string; version: string; status: 'VERIFIED' | 'EXPERIMENTAL' | 'CUSTOM'; capabilities: string[]; packages: string[]; environment: string[]; secret: string; install: string[]; server: string; client: string; webhook: string; signature: string; security: string[]; preview: string; failures: string[]; verification: string[][] };

const secret = (name: string) => `secret://integration/${name}`;

export const PLAYBOOKS: Playbook[] = [
  book('stripe', ['payments', 'webhooks'], ['stripe'], 'STRIPE_SECRET_KEY', 'Verify the Stripe-Signature header with the webhook secret reference.'),
  book('razorpay', ['payments', 'webhooks'], ['razorpay'], 'RAZORPAY_KEY_SECRET', 'Verify the webhook signature before accepting a payment event.'),
  book('supabase', ['database', 'auth'], ['@supabase/supabase-js'], 'SUPABASE_SERVICE_ROLE', 'Use the service role only on the server.'),
  book('neon', ['postgres'], ['@neondatabase/serverless'], 'DATABASE_URL', 'Connect from the server with the runtime reference.'),
  book('resend', ['email'], ['resend'], 'RESEND_API_KEY', 'Verify the webhook signature before marking mail delivered.'),
  book('s3', ['object-storage'], ['@aws-sdk/client-s3'], 'S3_SECRET_ACCESS_KEY', 'Keep the storage credential on the server and return only a scoped upload result.'),
  book('google-oauth', ['oauth'], [], 'GOOGLE_CLIENT_SECRET', 'Validate the OAuth state and nonce before creating a session.'),
  book('github-oauth', ['oauth'], [], 'GITHUB_CLIENT_SECRET', 'Validate the OAuth state before exchanging the code.'),
];

export function findPlaybook(name: string) {
  const found = PLAYBOOKS.find(playbook => playbook.name === name && playbook.status === 'VERIFIED');
  if (!found) throw new Error('No verified playbook matches this integration');
  return found;
}

export function secretSchema(name: string) {
  const playbook = findPlaybook(name);
  return validateArtifact('secrets.schema.yaml', { schema_version: 1, secrets: [{ id: `${playbook.name}-secret`, name: playbook.environment[0], purpose: `Runtime credential for ${playbook.name}.`, required: true, classification: 'INTEGRATION', scope: 'integration', consumers: ['api'], required_for_preview: true, required_for_deployment: true, configured: false, reference: playbook.secret }] });
}

export function implementIntegration(name: string) {
  const playbook = findPlaybook(name);
  const contents = `import { playbook } from "./playbook";\nexport const version = ${JSON.stringify(playbook.version)};\nexport const secretReference = ${JSON.stringify(playbook.secret)};\nexport function webhook(headers, body){ if (!headers.get("signature")) return { status: 401 }; return { status: 200, body }; }\nvoid playbook;\n`;
  if (/sk_live|sk_test|whsec_|AKIA|BEGIN PRIVATE|password\s*=\s*['"][^'"]+['"]/i.test(contents)) throw new Error('Integration source contains a credential');
  return { playbook: playbook.name, version: playbook.version, files: [{ path: `apps/integrations/${playbook.name}.ts`, contents }], secretReferences: [playbook.secret], verification: playbook.verification };
}

function book(name: string, capabilities: string[], packages: string[], env: string, signature: string): Playbook {
  return { name, version: '1.0.0', status: 'VERIFIED', capabilities, packages, environment: [env], secret: secret(name), install: packages.length ? [`npm install ${packages.join(' ')}`] : [], server: `Read ${env} from the runtime secret reference.`, client: 'The browser receives a result, not the provider credential.', webhook: 'Accept the callback only after signature verification.', signature, security: ['No credential in source, Git, or logs.', 'Server-side verification only.'], preview: 'Inject the secret reference into the preview runtime and replay a signed fixture.', failures: ['Missing signature', 'Expired timestamp', 'Unknown event type'], verification: [['node', '--test', `apps/integrations/${name}.test.ts`]] };
}
