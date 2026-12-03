# How to Run

1. Make sure your Module Finder API server is running (default: `http://localhost:80`).

2. Start the web interface:
   ```bash
   node serve.mjs
   ```

3. Open in your browser:
   ```
   http://localhost:3000
   ```

## Optional Overrides

If your API is on a different URL or you want a different UI port:

```bash
PORT=8080 API_URL=http://localhost:80 node serve.mjs
```

Default settings in the top bar (editable anytime):
- **Base URL**: *(leave blank — `serve.mjs` forwards requests to `API_URL`)*
- **Prefix**: `localtest`
- **X-API-Key**: `12345`
- **Max Scans**: `1`
