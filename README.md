# jmolina.dev

Sitio web personal y blog técnico construido con Hugo y Tailwind CSS.

## Desarrollo local

```bash
hugo server -D
```

Si modificas clases de Tailwind en `layouts/` o `assets/css/main.css`:

```bash
make dev
```

## Despliegue

El workflow en `.github/workflows/deploy.yml` compila el sitio con Hugo, minifica el CSS con Tailwind CLI y despliega en GitHub Pages en cada push a `main`.
