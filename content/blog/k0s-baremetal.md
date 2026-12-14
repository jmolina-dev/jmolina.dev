---
title: "Clúster Kubernetes bare-metal: AlmaLinux 10, k0s y Cilium (single-node)"
seoTitle: "Clúster Kubernetes bare-metal: AlmaLinux 10, k0s y Cilium"
breadcrumb: "Kubernetes Bare-Metal"
date: 2026-06-18
lastmod: 2026-06-18
category: "Sistemas y DevOps"
readingTime: "15 min de lectura"
image: "/img/k8s_baremetal.svg"
imageAlt: "Clúster Kubernetes bare-metal con k0s y Cilium"
description: "Guía paso a paso para desplegar un clúster Kubernetes bare-metal de un solo nodo en AlmaLinux 10 con k0s, Cilium CNI (eBPF sin kube-proxy), Traefik en hostNetwork y Cloudflare."
ogDescription: "Guía paso a paso para desplegar un clúster Kubernetes bare-metal de un solo nodo en AlmaLinux 10 con k0s, Cilium CNI y Traefik tras Cloudflare."
cardSummary: "Guía completa para desplegar un nodo único de producción en un servidor físico. Hardening perimetral, configuración declarativa, enrutamiento eBPF con Cilium y entrada de tráfico con Traefik."
tags:
  - k0s
  - Cilium
  - AlmaLinux
toc: true
relatedService: "/servicios/consultoria-devops-cloud/"
relatedServiceLabel: "Consultoría DevOps y Linux"
ctaTitle: "¿Necesitas diseñar o estabilizar servidores Linux o Kubernetes?"
ctaText: "Trabajo tanto en nube pública (GCP y multinube) como en bare-metal: redes, hardening, contenedores, CI/CD y observabilidad."
aliases:
  - /blog/k0s-baremetal.html
---

Guía paso a paso para levantar un clúster Kubernetes de un solo nodo en un servidor bare-metal con AlmaLinux 10, k0s, Cilium (eBPF sin kube-proxy) y Traefik detrás de Cloudflare.

### ¿Por qué montar este stack en bare-metal?

Frente a un Kubernetes gestionado en nube pública (EKS, GKE o AKS), un servidor dedicado en proveedores como Hetzner u OVH elimina el coste del plano de control, de los balanceadores de carga gestionados y buena parte de la factura de tráfico saliente. Por una fracción del presupuesto tienes CPU dedicada, RAM y discos NVMe locales.

A cambio, no hay red gestionada ni automatizaciones de nube: el cortafuegos del host, la persistencia en disco, el enrutamiento y los certificados corren de nuestra cuenta.

Cada pieza de este montaje resuelve una de esas partes sin añadir más complejidad de la necesaria:

* **k0s:** distribución de Kubernetes en un único binario sin dependencias externas del sistema, con menor consumo de memoria en reposo para el plano de control.
* **Cilium CNI (eBPF sin kube-proxy):** sustituye el encaminamiento basado en reglas lineales de `iptables` de kube-proxy por programas eBPF en el kernel de Linux. En un nodo único no vas a notar un milagro en CPU con pocos servicios, pero simplifica la pila de red, escala mejor al crecer el número de servicios y da soporte directo para `NetworkPolicy` avanzadas y observabilidad con Hubble.
* **Traefik en `hostNetwork` sin root:** en bare-metal no existe un `LoadBalancer` externo por defecto. Publicar el Ingress Controller en la red del host (`hostNetwork: true`) evita una capa extra de NAT y preserva el tráfico directo. Para no ejecutarlo como root en puertos privilegiados, escucha en `8000` y `8443` como usuario sin privilegios y `firewalld` redirige `80 -> 8000` y `443 -> 8443`.
* **Perímetro cerrado a las IPs de Cloudflare:** una zona dedicada en `firewalld` acepta peticiones HTTP/HTTPS únicamente desde los rangos oficiales de Cloudflare. Así evitamos que escáneres o tráfico directo a la IP pública del servidor se salten el proxy y el WAF.

{{< callout type="warning" title="Consideraciones multi-nodo" >}}
Esta configuración está pensada para un único servidor físico. Si más adelante pasas a varios nodos, cambian tres cosas:

* **Roles:** en `k0sctl.yaml` tendrás que separar los nodos entre *controller* (plano de control dedicado) y *worker* (nodos de carga), idealmente con 3 controladores para alta disponibilidad de etcd.
* **Red entre nodos:** Cilium necesitará encapsulación (VXLAN/Geneve) o enrutamiento nativo (por ejemplo con BGP) para conectar pods alojados en máquinas distintas.
* **Entrada de tráfico:** con varios nodos conviene usar un `DaemonSet` o anunciar IPs de tipo `LoadBalancer` mediante Cilium L2/BGP o MetalLB, además de sustituir el almacenamiento local por un volumen replicado o compartido (Longhorn, Ceph o NFS).
{{< /callout >}}

## 1. Cortafuegos, parámetros de kernel (sysctl) y red base

Sin un cortafuegos perimetral por delante del servidor, el filtrado depende del propio sistema operativo. AlmaLinux 10 usa `nftables` por debajo; configuraremos `firewalld` para dejar abierto solo lo imprescindible y ajustaremos `sysctl` para que el reenvío de paquetes y Cilium funcionen sin descartes.

### Paso A: parámetros de kernel (sysctl)

El kernel debe reenviar paquetes IPv4/IPv6 y tener el filtro de ruta inversa en modo laxo (`rp_filter = 2`) para que el enrutamiento asimétrico con eBPF no descarte tráfico válido. Crea el archivo `/etc/sysctl.d/99-kubernetes.conf`:

```ini
# Habilitar reenvío de paquetes IPv4 (Requisito para CNI/Pods)
net.ipv4.ip_forward = 1
net.ipv6.conf.all.forwarding = 1

# Configuración de rp_filter (Cilium requiere modo Loose para enrutamiento eBPF)
net.ipv4.conf.all.rp_filter = 2
net.ipv4.conf.default.rp_filter = 2
```

Recarga los parámetros del kernel:

```bash
sudo sysctl --system
```

### Paso B: evitar el error "no route to host" entre Cilium y firewalld

Con la configuración por defecto de `firewalld`, los paquetes que salen de los pods hacia el API Server (puerto `6443` o IP de servicio `10.96.0.1`) suelen quedar rechazados con el clásico `dial tcp 10.96.0.1:443: connect: no route to host`.

En `firewalld` no conviene usar comodines de interfaz estilo `iptables` (`lxc+` no hace coincidencia de prefijo en `firewalld`). Lo más limpio en AlmaLinux 10 es meter en la zona `trusted` los dos CIDRs internos del clúster (pods y servicios). En `firewalld`, las zonas por origen (`trusted`) tienen prioridad sobre la zona por interfaz (`public`), así que con eso los pods ya llegan al host y al API Server (`6443`) sin añadir reglas duplicadas en `public`. Solo falta permitir el `6443` desde tu IP de administración (o evitar abrirlo y usar un túnel SSH):

```bash
# Instalar y activar firewalld
sudo dnf install -y firewalld
sudo systemctl enable --now firewalld

# Dejar SSH habilitado en la zona pública
sudo firewall-cmd --zone=public --add-service=ssh --permanent

# Confiar únicamente en los CIDRs reales de pods (10.244.0.0/16) y servicios (10.96.0.0/12)
sudo firewall-cmd --zone=trusted --add-source=10.244.0.0/16 --permanent
sudo firewall-cmd --zone=trusted --add-source=10.96.0.0/12 --permanent

# Para operar con kubectl/cilium desde tu portátil: abre 6443 solo a tu IP fija
# (alternativa recomendada si tu IP cambia: omite esta regla y usa un túnel SSH -L 6443:127.0.0.1:6443)
sudo firewall-cmd --zone=public --add-rich-rule='rule family="ipv4" source address="<TU_IP_ADMIN>/32" port port="6443" protocol="tcp" accept' --permanent

sudo firewall-cmd --reload
```

Si dejas el puerto 22 expuesto en la zona pública, conviene añadir Fail2ban (además de deshabilitar el acceso por contraseña en `sshd_config`):

```bash
sudo dnf install epel-release -y
sudo dnf install fail2ban -y
sudo systemctl enable --now fail2ban
```

{{< callout type="info" title="Nota sobre SELinux" >}}
Con volúmenes locales (`hostPath` / `local-path-provisioner`), SELinux en modo *enforcing* puede rechazar la escritura de los contenedores sobre `/opt/local-path-provisioner`. Si ves `permission denied` en un pod, puedes comprobar rápido si viene de SELinux mirando `ausearch -m avc -ts recent` (o probando un instante con `setenforce 0` y volviendo a `1`), y solucionarlo de forma persistente etiquetando el directorio con `container_file_t`: `sudo semanage fcontext -a -t container_file_t "/opt/local-path-provisioner(/.*)?" && sudo restorecon -Rv /opt/local-path-provisioner`.
{{< /callout >}}

## 2. Despliegue declarativo con k0sctl

Usaremos `k0sctl` desde nuestra máquina local para instalar y versionar el clúster de forma reproducible. Para que Cilium tome el control completo de la red sin solaparse con `kube-proxy`, fijamos `provider: custom` y deshabilitamos `kubeProxy` dentro de `spec.network`.

Crea el archivo `k0sctl.yaml` en tu equipo:

```yaml
apiVersion: k0sctl.k0sproject.io/v1beta1
kind: Cluster
metadata:
  name: k0s-cluster
spec:
  hosts:
  - ssh:
      address: <IP_DEL_SERVIDOR>
      user: almalinux
      port: 22
      keyPath: ~/.ssh/tu_llave_privada
    role: single
  k0s:
    config:
      apiVersion: k0s.k0sproject.io/v1beta1
      kind: ClusterConfig
      spec:
        network:
          provider: custom
          podCIDR: 10.244.0.0/16
          serviceCIDR: 10.96.0.0/12
          kubeProxy:
            disabled: true
```

Aplica el manifiesto y extrae el `kubeconfig` en local para que `kubectl`, `helm` y la CLI de Cilium puedan conectar:

```bash
k0sctl apply --config k0sctl.yaml
mkdir -p ~/.kube
k0sctl kubeconfig --config k0sctl.yaml > ~/.kube/config
chmod 600 ~/.kube/config
```

## 3. Red eBPF: inyección de Cilium

El clúster está inicializado pero sin red (estado `NotReady`). Inyecta Cilium desde tu máquina local usando su CLI oficial.

### Paso A: instalar la CLI de Cilium (local)

```bash
CILIUM_CLI_VERSION=$(curl -s https://raw.githubusercontent.com/cilium/cilium-cli/main/stable.txt)
curl -L --fail -o cilium-linux-amd64.tar.gz "https://github.com/cilium/cilium-cli/releases/download/${CILIUM_CLI_VERSION}/cilium-linux-amd64.tar.gz"
sudo tar xzvfC cilium-linux-amd64.tar.gz /usr/local/bin
```

### Paso B: desplegar el CNI en el clúster

Al no tener kube-proxy, debes indicarle a Cilium la IP exacta del API Server para que pueda enrutar el tráfico de sistema:

```bash
cilium install \
  --set kubeProxyReplacement=true \
  --set k8sServiceHost=<IP_DEL_SERVIDOR> \
  --set k8sServicePort=6443
```

### Paso C: verificación

Comprueba que los programas eBPF se han compilado y los agentes están corriendo correctamente en el nodo:

```bash
cilium status --wait
```

## 4. Almacenamiento persistente dinámico

Kubernetes bare-metal carece de provisionadores de discos en la nube (como los EBS de AWS). Instala Local Path Provisioner para que las aplicaciones (ej. bases de datos SQLite/PostgreSQL) puedan reclamar carpetas del disco duro físico de forma automática mediante PVCs.

```bash
# Desplegar el controlador
kubectl apply -f https://raw.githubusercontent.com/rancher/local-path-provisioner/v0.0.35/deploy/local-path-storage.yaml

# Forzarlo como la clase de almacenamiento predeterminada
kubectl patch storageclass local-path -p '{"metadata": {"annotations":{"storageclass.kubernetes.io/is-default-class":"true"}}}'
```

## 5. Ingress controller: Traefik (hostNetwork y hardening)

Para gestionar la entrada de tráfico HTTP/HTTPS y los certificados SSL automáticos, utilizaremos Traefik. En bare-metal, la opción más directa y de mayor rendimiento es enlazar el Ingress Controller a la red física usando `hostNetwork: true`, evitando el overhead y la traducción de puertos de `hostPort` o `NodePort`.

Sin embargo, usar `hostNetwork: true` requiere resolver dos puntos clave de seguridad y red:

* **Resolución DNS interna:** un pod en `hostNetwork` usa por defecto el `/etc/resolv.conf` del host, perdiendo la resolución de nombres internos de Kubernetes (`.svc.cluster.local`). Para que Traefik siga viendo los servicios internos, fijamos la política DNS en `ClusterFirstWithHostNet`.
* **Ejecución sin root (non-root):** levantar Traefik como root (`runAsUser: 0`) para escuchar en los puertos 80/443 del host es un riesgo innecesario. Lo ejecutamos sin privilegios escuchando en los puertos 8000 y 8443 y redirigimos el tráfico desde el firewall del host (`80 -> 8000` y `443 -> 8443`).

Aplica la redirección en el firewall del host (si vas a usar Cloudflare en el paso 6, puedes aplicarlo directamente en la zona `cloudflare`):

```bash
sudo firewall-cmd --zone=public --add-forward-port=port=80:proto=tcp:toport=8000 --permanent
sudo firewall-cmd --zone=public --add-forward-port=port=443:proto=tcp:toport=8443 --permanent
sudo firewall-cmd --reload
```

Si el dominio está detrás del proxy de **Cloudflare** (nube naranja activa), el reto TLS-ALPN-01 por defecto (`tlschallenge`) falla porque Cloudflare termina la conexión TLS en su borde. Usando `httpchallenge` en el puerto `80` (`8000` en el contenedor) funciona siempre que Cloudflare no bloquee `/.well-known/acme-challenge/`; como alternativa todavía más limpia detrás de proxy naranja puedes usar el reto `dnsChallenge` con un token API de Cloudflare.

Crea el archivo `traefik-values.yaml` respetando el esquema del chart oficial `traefik/traefik` (`hostNetwork`, `dnsPolicy`, `podSecurityContext`, `securityContext` y `ports` en la raíz):

```yaml
hostNetwork: true
dnsPolicy: ClusterFirstWithHostNet

podSecurityContext:
  runAsNonRoot: true
  runAsUser: 65532
  runAsGroup: 65532
  fsGroup: 65532

securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities:
    drop: [ALL]

service:
  type: ClusterIP

ports:
  web:
    port: 8000
    expose:
      default: true
    exposedPort: 80
  websecure:
    port: 8443
    expose:
      default: true
    exposedPort: 443

persistence:
  enabled: true
  storageClass: "local-path"
  path: "/data"
  size: 128Mi

additionalArguments:
  - "--certificatesresolvers.letsencrypt.acme.httpchallenge=true"
  - "--certificatesresolvers.letsencrypt.acme.httpchallenge.entrypoint=web"
  - "--certificatesresolvers.letsencrypt.acme.email=admin@tudominio.com"
  - "--certificatesresolvers.letsencrypt.acme.storage=/data/acme.json"
```

*Nota sobre permisos con `local-path-provisioner`:* los volúmenes `hostPath` no siempre aplican `fsGroup` al directorio recién creado. Si Traefik registra `permission denied` al escribir `/data/acme.json`, ajusta el propietario del directorio del PVC en el host a `65532:65532` o añade un `initContainer` breve que ejecute `chown 65532:65532 /data`.

Aplica la configuración vía Helm:

```bash
helm repo add traefik https://helm.traefik.io/traefik
helm repo update
helm upgrade --install traefik traefik/traefik -n kube-system -f traefik-values.yaml
```

## 6. Integración perimetral con Cloudflare

Con Traefik ya escuchando en `8000` y `8443`, conviene cerrar los puertos `80` y `443` en el host para que **solo acepten conexiones desde las IPs oficiales de Cloudflare**. Así nadie puede atacar directamente la IP pública del servidor saltándose el proxy y el WAF.

### Paso A: filtrar las IPs oficiales de Cloudflare en firewalld

Creamos una zona de `firewalld` dedicada a Cloudflare, cargamos tanto sus rangos IPv4 como IPv6 y retiramos HTTP/HTTPS y las redirecciones de la zona pública general. Una vez emitido el certificado de Let's Encrypt, conviene fijar el modo SSL/TLS de Cloudflare en **Full (Strict)**.

```bash
# 1. Crear una zona en firewalld exclusiva para Cloudflare
sudo firewall-cmd --new-zone=cloudflare --permanent
sudo firewall-cmd --reload

# 2. Agregar los rangos IPv4 e IPv6 oficiales de Cloudflare a la zona
for ip in $(curl -fsS https://www.cloudflare.com/ips-v4) $(curl -fsS https://www.cloudflare.com/ips-v6); do
  sudo firewall-cmd --zone=cloudflare --add-source="$ip" --permanent
done

# 3. Habilitar la redirección interna de puertos (80->8000, 443->8443) en la nueva zona
sudo firewall-cmd --zone=cloudflare --add-forward-port=port=80:proto=tcp:toport=8000 --permanent
sudo firewall-cmd --zone=cloudflare --add-forward-port=port=443:proto=tcp:toport=8443 --permanent

# 4. Quitar HTTP/HTTPS y las redirecciones de la zona pública general
sudo firewall-cmd --zone=public --remove-service=http --permanent
sudo firewall-cmd --zone=public --remove-service=https --permanent
sudo firewall-cmd --zone=public --remove-port=80/tcp --permanent
sudo firewall-cmd --zone=public --remove-port=443/tcp --permanent
sudo firewall-cmd --zone=public --remove-forward-port=port=80:proto=tcp:toport=8000 --permanent
sudo firewall-cmd --zone=public --remove-forward-port=port=443:proto=tcp:toport=8443 --permanent

sudo firewall-cmd --reload
```

### Paso B: evitar errores TLS en subdominios de segundo nivel

Si publicas subdominios anidados como `preprod.app.tudominio.com`, el navegador devolverá `ERR_SSL_VERSION_OR_CIPHER_MISMATCH`.

El certificado Universal gratuito de Cloudflare solo cubre el dominio raíz (`tudominio.com`) y un único nivel comodín (`*.tudominio.com`). Para evitarlo sin pagar el complemento de certificados avanzados, basta con aplanar el nombre usando guiones:

<div class="grid grid-cols-1 md:grid-cols-2 gap-4 my-6">
    <div class="p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl">
        <span class="text-xs font-bold text-rose-500 uppercase tracking-wider block mb-1">Estructura inválida</span>
        <span class="font-mono text-slate-800 dark:text-slate-200 font-bold block">preprod.app.tudominio.com</span>
        <span class="text-xs text-slate-500 dark:text-slate-400 mt-1 block">Requiere Advanced Certificate Manager de pago para cubrir el segundo nivel.</span>
    </div>
    <div class="p-4 bg-teal-500/10 border border-teal-500/30 rounded-xl">
        <span class="text-xs font-bold text-teal-500 uppercase tracking-wider block mb-1">Estructura válida (gratuita)</span>
        <span class="font-mono text-slate-800 dark:text-slate-200 font-bold block">preprod-app.tudominio.com</span>
        <span class="text-xs text-slate-500 dark:text-slate-400 mt-1 block">Cubierto directamente por el comodín gratuito *.tudominio.com.</span>
    </div>
</div>

## 7. Plantilla Helm de Ingress con certresolver

Al declarar un `Ingress` con Traefik hay un detalle fácil de pasar por alto: **si rellenas `secretName` dentro de `spec.tls`, Traefik intenta cargar ese `Secret` de Kubernetes** en lugar de usar el `certresolver` de Let's Encrypt, y si el secreto no existe falla con `secret does not exist`.

Si despliegas tus aplicaciones con un chart de Helm propio (`templates/ingress.yaml`), puedes dejar `secretName` condicional para que solo se incluya cuando no uses resolvedor automático:

```yaml
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: app-ingress
  annotations:
    # 1. Habilitar enrutamiento TLS en Traefik
    traefik.ingress.kubernetes.io/router.tls: "true"
    {{- if .Values.ingress.tlsResolver }}
    # 2. Especificar el resolvedor Let's Encrypt configurado
    traefik.ingress.kubernetes.io/router.tls.certresolver: {{ .Values.ingress.tlsResolver | quote }}
    {{- end }}
spec:
  ingressClassName: {{ .Values.ingress.className | quote }}
  {{- if or .Values.ingress.tlsSecret .Values.ingress.tlsResolver }}
  tls:
    - hosts:
        - {{ .Values.ingress.host | quote }}
      # 3. Omitir por completo secretName si usamos resolvedor automático
      {{- if and .Values.ingress.tlsSecret (not .Values.ingress.tlsResolver) }}
      secretName: {{ .Values.ingress.tlsSecret | quote }}
      {{- end }}
  {{- end }}
  rules:
    - host: {{ .Values.ingress.host | quote }}
      http:
        paths:
          - path: /
            pathType: Prefix
            backend:
              service:
                name: app-gateway
                port:
                  number: 8080
```

Con esto tienes el nodo listo en hardware dedicado: red eBPF con Cilium, volúmenes dinámicos locales, Traefik sin root y puertos web limitados a Cloudflare. Dos cosas que no conviene olvidar después: programar la actualización periódica de las listas de IPs de Cloudflare en `firewalld` y sacar copias externas de `/opt/local-path-provisioner`.
