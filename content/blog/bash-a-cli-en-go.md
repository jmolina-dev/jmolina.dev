---
title: "Cuándo jubilar un script de Bash y sustituirlo por una CLI en Go"
seoTitle: "Cuándo jubilar un script de Bash y pasar a una CLI en Go"
breadcrumb: "De Bash a Go"
date: 2026-12-02
lastmod: 2026-12-02
category: "Go y DevOps"
readingTime: "10 min de lectura"
image: "/img/go_cli_devops.svg"
imageAlt: "CLI en Go para DevOps"
description: "Criterio práctico para saber cuándo un script de Bash en operaciones se ha quedado corto y cómo sustituirlo por una CLI en Go sin dependencias externas, con concurrencia, timeouts y tests."
ogDescription: "Cómo identificar el límite de Bash en tareas DevOps y construir una CLI en Go compilada en un único binario estático."
cardSummary: "Cuándo deja de compensar mantener un script de operaciones en Bash y ejemplo en Go (solo librería estándar) con concurrencia, caducidad TLS, tests y binario estático."
tags:
  - Go
  - CLI
  - SRE
toc: true
relatedService: "/servicios/desarrollo-go-web/"
relatedServiceLabel: "Desarrollo en Go y CI/CD"
ctaTitle: "¿Tienes scripts frágiles o tareas manuales que automatizar?"
ctaText: "Desarrollo herramientas CLI y servicios en Go compilados en un único binario, además de pipelines CI/CD listos para producción."
aliases:
  - /blog/bash-a-cli-en-go.html
---

Muchas utilidades internas de un equipo de sistemas empiezan igual: un script de Bash de 20 líneas que resuelve una necesidad concreta. Con el tiempo crece hasta las 300 líneas, encadena `curl`, `jq` y `awk`, falla en silencio cuando cambia una variable y mantenerlo cuesta más que reescribirlo.

Para encadenar cuatro comandos del sistema o programar una tarea corta en `cron`, Bash sigue siendo la herramienta más directa. El límite aparece cuando el script se convierte en una aplicación real sin tipos, sin tests y sin control de concurrencia.

## 1. Cuándo deja de compensar usar Bash

* **Dependencias implícitas en cada máquina:** el script asume que `jq`, `curl`, GNU `sed` y una versión concreta de OpenSSL están disponibles en todos los servidores o runners de CI.
* **Llamadas HTTP y JSON anidado:** en cuanto hacen falta reintentos, cabeceras de autenticación, control de códigos de estado y parseo de respuestas JSON, Bash se vuelve difícil de mantener.
* **Concurrencia:** comprobar 30 servicios o consultar varias APIs en paralelo a base de `&`, `wait` y ficheros temporales en `/tmp` complica cualquier depuración.
* **Flags, ayuda y salida estructurada:** cuando la herramienta pasa a usarla todo el equipo y necesita `--help`, `--timeout` o `--json` para integrarse en un pipeline.
* **Pruebas automáticas:** un binario en Go se valida en milisegundos con `go test` y servidores HTTP simulados sin tocar ningún entorno real.

## 2. Ejemplo práctico: comprobación de endpoints HTTP y caducidad TLS

Un caso habitual en operaciones: recorrer una lista de URLs internas o públicas, medir la latencia, verificar que responden HTTP 200 y revisar cuántos días le quedan al certificado TLS. En Bash suele quedar algo así:

```bash
#!/bin/bash
# Secuencial, depende de curl + openssl + awk, y sin salida estructurada
while IFS= read -r url; do
  [ -z "$url" ] && continue
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 3 "$url")
  host=$(echo "$url" | awk -F/ '{print $3}')
  exp=$(echo | openssl s_client -servername "$host" -connect "$host:443" 2>/dev/null \
    | openssl x509 -noout -enddate 2>/dev/null | cut -d= -f2)
  echo "$code $url (${exp:-sin-tls})"
done < endpoints.txt
```

Con 3 URLs funciona. Con 40 URLs, alguna caída esperando timeout, un puerto no estándar o una ejecución dentro de una imagen Alpine mínima, empiezan los parches.

## 3. La misma herramienta en Go (solo librería estándar)

Con la librería estándar de Go (`net/http`, `flag`, `context` y `encoding/json`) no hace falta añadir dependencias externas para montar una CLI con concurrencia limitada, timeouts, lectura directa del certificado TLS y salida en texto o JSON:

```go
package main

import (
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"sync"
	"time"
)

type CheckResult struct {
	URL         string `json:"url"`
	Status      int    `json:"status"`
	LatencyMS   int64  `json:"latency_ms"`
	TLSDaysLeft *int   `json:"tls_days_left,omitempty"`
	Err         string `json:"error,omitempty"`
}

func checkURL(ctx context.Context, client *http.Client, target string) CheckResult {
	start := time.Now()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return CheckResult{URL: target, Err: err.Error()}
	}

	resp, err := client.Do(req)
	if err != nil {
		return CheckResult{URL: target, LatencyMS: time.Since(start).Milliseconds(), Err: err.Error()}
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))

	var daysLeft *int
	if resp.TLS != nil && len(resp.TLS.PeerCertificates) > 0 {
		d := int(time.Until(resp.TLS.PeerCertificates[0].NotAfter).Hours() / 24)
		daysLeft = &d
	}

	return CheckResult{
		URL:         target,
		Status:      resp.StatusCode,
		LatencyMS:   time.Since(start).Milliseconds(),
		TLSDaysLeft: daysLeft,
	}
}

func main() {
	timeout := flag.Duration("timeout", 3*time.Second, "Timeout por petición HTTP")
	concurrency := flag.Int("concurrency", 10, "Número máximo de peticiones en paralelo")
	asJSON := flag.Bool("json", false, "Devolver salida en formato JSON")
	flag.Parse()

	urls := flag.Args()
	if len(urls) == 0 {
		fmt.Fprintln(os.Stderr, "Uso: healthcheck [--timeout 3s] [--concurrency 10] [--json] URL...")
		os.Exit(2)
	}
	if *concurrency < 1 {
		*concurrency = 1
	}

	client := &http.Client{}
	results := make([]CheckResult, len(urls))
	sem := make(chan struct{}, *concurrency)
	var wg sync.WaitGroup

	for i, u := range urls {
		wg.Add(1)
		go func(idx int, target string) {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()

			ctx, cancel := context.WithTimeout(context.Background(), *timeout)
			defer cancel()
			results[idx] = checkURL(ctx, client, target)
		}(i, u)
	}
	wg.Wait()

	hasFailure := false
	for _, r := range results {
		if r.Err != "" || r.Status >= 400 {
			hasFailure = true
		}
	}

	if *asJSON {
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		if err := enc.Encode(results); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	} else {
		for _, r := range results {
			if r.Err != "" {
				fmt.Printf("FAIL  %-35s  %s\n", r.URL, r.Err)
				continue
			}
			tlsInfo := "n/a"
			if r.TLSDaysLeft != nil {
				tlsInfo = fmt.Sprintf("%dd", *r.TLSDaysLeft)
			}
			fmt.Printf("%d   %-35s  %4dms  TLS: %s\n", r.Status, r.URL, r.LatencyMS, tlsInfo)
		}
	}

	if hasFailure {
		os.Exit(1)
	}
}
```

El semáforo con canal (`sem := make(chan struct{}, *concurrency)`) limita las peticiones simultáneas para no saturar conexiones si la lista es larga; el código de salida (`os.Exit(1)`) permite enchufarlo directamente en un pipeline o en `cron`; y la opción `--json` devuelve una salida estructurada sin tener que parsear columnas de texto.

## 4. Tests unitarios con httptest

Con `net/http/httptest` puedes levantar servidores HTTP efímeros en memoria y comprobar cómo responde tu herramienta ante un 200 o un 503 antes de subir nada al repositorio:

```go
package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestCheckURL(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer srv.Close()

	res := checkURL(context.Background(), &http.Client{Timeout: time.Second}, srv.URL)
	if res.Status != http.StatusServiceUnavailable {
		t.Fatalf("esperaba 503, recibido %d (err: %s)", res.Status, res.Err)
	}
}
```

## 5. Compilación estática para Linux

Una ventaja práctica de Go frente a Python o Node en servidores Linux es la distribución: compilas desde tu equipo para `amd64` o `arm64` y copias un único ejecutable al servidor, sin instalar runtimes, `venv` ni depender de la versión de `glibc`:

```bash
# Inicializar módulo y lanzar tests
go mod init healthcheck
go test -v ./...

# Compilar binario estático para Linux x86_64 (~6 MB, sin dependencias)
CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -ldflags="-s -w" -o healthcheck .

# Probarlo contra varios servicios en paralelo
./healthcheck --timeout 3s https://jmolina.dev https://github.com
```

## 6. Cuándo elegir Bash, Python o Go

<div class="grid grid-cols-1 md:grid-cols-3 gap-4 my-6">
    <div class="p-5 bg-white/50 dark:bg-slate-900/50 border border-slate-200 dark:border-slate-800 rounded-xl">
        <span class="text-xs font-bold text-teal-600 dark:text-teal-400 uppercase tracking-wider block mb-2">Bash</span>
        <p class="!text-sm !mb-0 text-slate-600 dark:text-slate-400 leading-relaxed">
            Scripts cortos (&lt;80 líneas) que solo pegan comandos del sistema (<code>tar</code>, <code>rsync</code>, <code>docker compose</code>) sin lógica compleja.
        </p>
    </div>
    <div class="p-5 bg-white/50 dark:bg-slate-900/50 border border-slate-200 dark:border-slate-800 rounded-xl">
        <span class="text-xs font-bold text-teal-600 dark:text-teal-400 uppercase tracking-wider block mb-2">Python</span>
        <p class="!text-sm !mb-0 text-slate-600 dark:text-slate-400 leading-relaxed">
            Scripts puntuales de análisis de datos, CSV/Excel o integraciones rápidas donde ya existe un entorno controlado.
        </p>
    </div>
    <div class="p-5 bg-white/50 dark:bg-slate-900/50 border border-slate-200 dark:border-slate-800 rounded-xl">
        <span class="text-xs font-bold text-teal-600 dark:text-teal-400 uppercase tracking-wider block mb-2">Go</span>
        <p class="!text-sm !mb-0 text-slate-600 dark:text-slate-400 leading-relaxed">
            Herramientas internas que se quedan en producción o CI/CD, necesitan concurrencia, tests y distribuirse como un único binario.
        </p>
    </div>
</div>

Cuando un script de Bash acaba necesitando `jq`, `xargs -P` y control manual de errores en varios servidores, reescribirlo en Go suele llevar menos tiempo del que se pierde depurando fallos silenciosos en producción.
