---
'@pastoria/runtime': minor
'@pastoria/server': minor
'@pastoria/vite': minor
---

Use Web Requests and Responses for API routes, GraphQL hooks, and streaming SSR.
Regenerate routes and migrate Express route exports to functions taking a
request and path parameters. The Node server keeps its middleware adapter. Use
`pastoria({target: 'worker'})` to build a Cloudflare Worker.
