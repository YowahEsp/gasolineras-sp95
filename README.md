# gasolineras-sp95
gasolineras-sp95

## Cómo funciona

- `index.html`: la app, publicada en GitHub Pages.
- `worker.js`: el Worker de Cloudflare que consulta los precios (Geoportal de Gasolineras y, si falla, la API REST del Ministerio).
- `wrangler.jsonc`: configuración del Worker. Cada cambio en `main` se despliega solo en Cloudflare.
