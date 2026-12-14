---
title: "Seguridad en runtime con eBPF y Tetragon en Kubernetes"
seoTitle: "eBPF y Cilium Tetragon en Kubernetes: guía práctica"
breadcrumb: "eBPF y Tetragon"
date: 2026-12-14
lastmod: 2026-12-14
category: "Seguridad y eBPF"
readingTime: "8 min de lectura"
image: "/img/ebpf_tetragon.svg"
imageAlt: "Observabilidad y bloqueo en tiempo real en el kernel Linux con eBPF y Cilium Tetragon"
description: "Guía práctica de eBPF y Cilium Tetragon en Kubernetes: despliegue con Helm, inspección de eventos en vivo con tetra y políticas TracingPolicyNamespaced para auditar y bloquear accesos."
ogDescription: "Cómo desplegar Cilium Tetragon en Kubernetes, inspeccionar procesos y aperturas de ficheros en el kernel con eBPF y aplicar TracingPolicyNamespaced."
cardSummary: "Cómo desplegar Cilium Tetragon en Kubernetes, inspeccionar procesos y ficheros desde el kernel con eBPF y escribir una TracingPolicyNamespaced sin tocar las imágenes."
tags:
  - eBPF
  - Tetragon
  - Kubernetes
toc: true
relatedService: "/servicios/consultoria-devops-cloud/"
relatedServiceLabel: "Consultoría DevOps y Kubernetes"
ctaTitle: "¿Necesitas reforzar seguridad u observabilidad en Kubernetes?"
ctaText: "Diseño y opero clústeres Kubernetes en nube y bare-metal con Cilium eBPF, políticas de red, observabilidad y hardening de producción."
---

En Kubernetes suele haber buena visibilidad del tráfico HTTP y del estado de los pods, pero poca de lo que ocurre dentro del sistema operativo de cada contenedor: qué binarios se ejecutan, qué ficheros intenta leer un proceso o cuándo alguien abre una shell inesperada.

**Cilium Tetragon** cubre ese punto mediante **eBPF** en el kernel de Linux. Corre como un `DaemonSet` por nodo, añade el contexto de Kubernetes (namespace, pod, contenedor) a cada evento del kernel y permite auditar o cortar acciones mediante CRDs en YAML, sin modificar imágenes ni añadir sidecars.

## 1. Qué hace eBPF aquí (y qué necesita el nodo)

Todos los contenedores de un nodo comparten el mismo kernel Linux. Cada `execve`, apertura de fichero o conexión TCP atraviesa el kernel; eBPF permite enganchar programas verificados directamente en esos puntos (*kprobes*, *tracepoints* o *LSM hooks*) sin compilar módulos del kernel ni interceptar llamadas desde espacio de usuario.

Para usar Tetragon con políticas de bloqueo necesitas un kernel Linux **>= 5.3** con BTF habilitado (`CONFIG_DEBUG_INFO_BTF=y`), que viene activado por defecto en AlmaLinux 9/10, Ubuntu 22.04+, Debian 12+ y los nodos gestionados de GKE/EKS. En un nodo Linux se comprueba en un segundo:

```bash
ls -lh /sys/kernel/btf/vmlinux
```

{{< callout type="info" title="Independiente del CNI de red" >}}
Aunque Tetragon forma parte del proyecto Cilium (del que hablo en la guía de [Kubernetes bare-metal con k0s y Cilium](/blog/k0s-baremetal/)), no requiere usar Cilium como CNI. Funciona igual sobre Flannel, Calico, GKE, EKS o `kind`.
{{< /callout >}}

## 2. Despliegue con Helm

Instala Tetragon en `kube-system` desde el repositorio oficial de Cilium:

```bash
helm repo add cilium https://helm.cilium.io
helm repo update

helm install tetragon cilium/tetragon -n kube-system
kubectl rollout status -n kube-system ds/tetragon -w
```

Sin configurar ninguna política adicional, el `DaemonSet` ya registra las ejecuciones y salidas de procesos en todos los nodos del clúster.

## 3. Ver procesos de un pod en tiempo real

La CLI `tetra` viene dentro del propio contenedor de Tetragon, así que puedes probarlo sin instalar nada en local. Crea un namespace `demo` y un pod de pruebas con Alpine:

```bash
kubectl create namespace demo
kubectl run test-pod -n demo --labels="app=demo" --image=alpine:3.21 -- sleep 3600
```

En una terminal, abre el stream de eventos filtrado al namespace `demo`:

```bash
kubectl exec -ti -n kube-system ds/tetragon -c tetragon -- \
  tetra getevents -o compact --namespace demo
```

En otra terminal, lanza un par de comandos dentro del pod:

```bash
kubectl exec -n demo test-pod -- id
kubectl exec -n demo test-pod -- sh -c "ls /etc && whoami"
```

En la primera terminal irán saliendo los eventos conforme se ejecutan en el kernel, con namespace, pod, ruta del binario, argumentos y estado de salida:

```plaintext
🚀 process demo/test-pod /usr/bin/id
💥 exit    demo/test-pod /usr/bin/id 0
🚀 process demo/test-pod /bin/sh -c "ls /etc && whoami"
🚀 process demo/test-pod /bin/ls /etc
💥 exit    demo/test-pod /bin/ls 0
🚀 process demo/test-pod /usr/bin/whoami
💥 exit    demo/test-pod /usr/bin/whoami 0
💥 exit    demo/test-pod /bin/sh -c "ls /etc && whoami" 0
```

## 4. Auditar y bloquear ficheros con TracingPolicyNamespaced

Para vigilar aperturas de ficheros sensibles hay que definir una política. En lugar de usar una `TracingPolicy` global (que afectaría a todo el nodo, incluidos `kube-system` y procesos del host como `sshd`), conviene acotar siempre el alcance con `TracingPolicyNamespaced` y `podSelector`.

### Primero observar (sin bloqueo)

Este manifiesto (`policy-shadow.yaml`) engancha `security_file_open` en el kernel para registrar cualquier intento de abrir `/etc/shadow` desde pods con etiqueta `app=demo` dentro del namespace `demo`:

```yaml
apiVersion: cilium.io/v1alpha1
kind: TracingPolicyNamespaced
metadata:
  name: vigilar-etc-shadow
  namespace: demo
spec:
  podSelector:
    matchLabels:
      app: demo
  kprobes:
    - call: "security_file_open"
      syscall: false
      args:
        - index: 0
          type: "file"
      selectors:
        - matchArgs:
            - index: 0
              operator: "Equal"
              values:
                - "/etc/shadow"
```

Aplícala, comprueba que figura cargada y prueba a leer el fichero (la imagen oficial de Alpine corre como `uid=0`, así que el `cat` funcionará):

```bash
kubectl apply -f policy-shadow.yaml
kubectl get tracingpoliciesnamespaced -n demo
kubectl exec -n demo test-pod -- cat /etc/shadow
```

El comando devuelve el fichero con normalidad, pero en `tetra getevents` aparece registrado el evento `open` junto al pod y el binario que lo abrió:

```plaintext
🚀 process demo/test-pod /bin/cat /etc/shadow
📬 open    demo/test-pod /bin/cat /etc/shadow
💥 exit    demo/test-pod /bin/cat /etc/shadow 0
```

### Pasar a bloqueo con Sigkill

Una vez verificado durante un tiempo que ninguna carga legítima (arranque, probes o backups) abre esa ruta, añade `matchActions` con `action: Sigkill`:

```yaml
apiVersion: cilium.io/v1alpha1
kind: TracingPolicyNamespaced
metadata:
  name: vigilar-etc-shadow
  namespace: demo
spec:
  podSelector:
    matchLabels:
      app: demo
  kprobes:
    - call: "security_file_open"
      syscall: false
      args:
        - index: 0
          type: "file"
      selectors:
        - matchArgs:
            - index: 0
              operator: "Equal"
              values:
                - "/etc/shadow"
          matchActions:
            - action: Sigkill
```

Reaplica y vuelve a probar:

```bash
kubectl apply -f policy-shadow.yaml
kubectl exec -n demo test-pod -- cat /etc/shadow
```

El proceso muere antes de leer el fichero y `kubectl exec` sale con código 137 (`128 + 9`):

```plaintext
command terminated with exit code 137
```

Y en `tetra getevents` el cierre ya refleja `SIGKILL`:

```plaintext
🚀 process demo/test-pod /bin/cat /etc/shadow
📬 open    demo/test-pod /bin/cat /etc/shadow
💥 exit    demo/test-pod /bin/cat /etc/shadow SIGKILL
```

### Matiz importante: kprobe + Sigkill frente a BPF LSM + Override

La política anterior usa una `kprobe` con `action: Sigkill`. Por debajo llama a `bpf_send_signal(SIGKILL)`: funciona en prácticamente cualquier kernel Linux `>= 5.3` y mata al proceso al salir de la llamada al sistema, antes de que pueda leer el descriptor de fichero en espacio de usuario.

Si necesitas **denegar la operación de forma síncrona devolviendo `EPERM` sin matar el proceso** (por ejemplo, para bloquear una acción concreta dentro de un binario de larga duración), Tetragon soporta `lsmhooks` (`hook: "file_open"`) con `action: Override` (`argError: -1`). Eso sí, requiere que el kernel del nodo tenga BPF LSM habilitado (`cat /sys/kernel/security/lsm` debe incluir `bpf`).

## 5. Limpieza y uso fuera del laboratorio

Para borrar la prueba del clúster:

```bash
kubectl delete namespace demo
```

En un clúster real, lo habitual no es mirar `tetra getevents` a mano, sino recoger la salida JSON de Tetragon desde el agente de logs (Promtail/Fluent Bit hacia Loki o Elasticsearch) y monitorizar las métricas Prometheus que expone el propio `DaemonSet`. Como criterio general, despliega cada política nueva primero solo en observación, revisa durante unos días que no haya falsos positivos y activa `Sigkill` únicamente en reglas bien acotadas por namespace y etiquetas.
