import { z } from 'zod';

const configuration = z.object({
  NODE_ENV: z.enum(['production', 'test', 'development']).default('production'),
  DATABASE_URL: z.string().url().refine(value => ['postgres:', 'postgresql:'].includes(new URL(value).protocol)),
  R2_ENDPOINT: z.string().url(),
  R2_BUCKET: z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/),
  R2_ACCESS_KEY_ID: z.string().min(1),
  R2_SECRET_ACCESS_KEY: z.string().min(1),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
});
export type Configuration = z.infer<typeof configuration>;

export function readConfiguration(env: NodeJS.ProcessEnv): Configuration {
  const result = configuration.safeParse(env);
  if (!result.success) throw new Error('Invalid service configuration: ' + result.error.issues.map(issue => issue.path.join('.')).join(', '));
  const config = result.data;
  const endpoint = new URL(config.R2_ENDPOINT);
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash || endpoint.pathname !== '/') throw new Error('Invalid object storage endpoint');
  if (config.NODE_ENV === 'production' && (endpoint.protocol !== 'https:' || !endpoint.hostname.endsWith('.r2.cloudflarestorage.com'))) {
    throw new Error('Production object storage must use an HTTPS Cloudflare R2 endpoint');
  }
  if (config.NODE_ENV !== 'production' && endpoint.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
    throw new Error('Unencrypted object storage is allowed only on loopback in development');
  }
  return config;
}
