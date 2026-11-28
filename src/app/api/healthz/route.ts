import { connection } from "next/server";

const GIT_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;

function readBuildSha(): string | undefined {
  // Render source deploys provide the commit without a manually maintained label.
  const candidates = [process.env.RENDER_GIT_COMMIT, process.env.RABET_BUILD_SHA];
  for (const candidate of candidates) {
    const sha = candidate?.trim();
    if (sha && GIT_SHA_PATTERN.test(sha)) return sha.toLowerCase();
  }
  return undefined;
}

/**
 * Container liveness probe (`GET /api/healthz`).
 *
 * Deliberately contacts neither Neon/PostgreSQL nor Telegram, and does not
 * inspect secrets or authentication state. Calling `connection()` opts out of
 * build-time Cache Components prerendering so every probe proves the live
 * Node.js HTTP server is accepting requests at runtime.
 */
export async function GET(): Promise<Response> {
  await connection();

  const sha = readBuildSha();
  const body = sha ? { status: "ok", sha } : { status: "ok" };

  return Response.json(body, {
    status: 200,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}
