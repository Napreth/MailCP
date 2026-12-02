interface PagesEnv {
  ADMIN_ORIGIN: string;
  MAILCP: Fetcher;
}

export const onRequest: PagesFunction<PagesEnv> = ({ request, env }) => {
  if (new URL(request.url).origin !== new URL(env.ADMIN_ORIGIN).origin) {
    return new Response("Unknown host.", { status: 404 });
  }
  return env.MAILCP.fetch(new Request(request, { redirect: "manual" }));
};
