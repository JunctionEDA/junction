{{/* Chart name, truncated to the 63-character DNS label limit. */}}
{{- define "junction.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Fully qualified release name. */}}
{{- define "junction.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "junction.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* Common labels; pass a dict with "ctx" (root context) and "component". */}}
{{- define "junction.labels" -}}
helm.sh/chart: {{ include "junction.chart" .ctx }}
{{ include "junction.selectorLabels" . }}
app.kubernetes.io/version: {{ .ctx.Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .ctx.Release.Service }}
app.kubernetes.io/part-of: junction
{{- end }}

{{- define "junction.selectorLabels" -}}
app.kubernetes.io/name: {{ include "junction.name" .ctx }}
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "junction.coreName" -}}{{ include "junction.fullname" . }}{{- end }}
{{- define "junction.eeName" -}}{{ printf "%s-enterprise" (include "junction.fullname" .) | trunc 63 | trimSuffix "-" }}{{- end }}
{{- define "junction.pgName" -}}{{ printf "%s-postgresql" (include "junction.fullname" .) | trunc 63 | trimSuffix "-" }}{{- end }}

{{- define "junction.coreSecretName" -}}
{{- default (printf "%s-core" (include "junction.fullname" .)) .Values.secrets.existingCoreSecret }}
{{- end }}
{{- define "junction.eeSecretName" -}}
{{- default (printf "%s-enterprise" (include "junction.fullname" .)) .Values.secrets.existingEeSecret }}
{{- end }}
{{- define "junction.pgSecretName" -}}
{{- default (include "junction.pgName" .) .Values.postgresql.existingSecret }}
{{- end }}

{{- define "junction.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "junction.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/* Image reference; pass a dict with "ctx" and "image" (repository, tag, digest). */}}
{{- define "junction.image" -}}
{{- $registry := .ctx.Values.global.imageRegistry -}}
{{- $repo := .image.repository -}}
{{- if $registry }}{{ $repo = printf "%s/%s" (trimSuffix "/" $registry) $repo }}{{ end -}}
{{- if .image.digest -}}
{{ $repo }}@{{ .image.digest }}
{{- else -}}
{{ $repo }}:{{ default .ctx.Chart.AppVersion .image.tag }}
{{- end -}}
{{- end }}

{{/* The public URL: publicUrl, else the first ingress host. */}}
{{- define "junction.publicUrl" -}}
{{- if .Values.publicUrl -}}
{{ trimSuffix "/" .Values.publicUrl }}
{{- else if and .Values.ingress.enabled .Values.ingress.hosts -}}
{{ ternary "https" "http" (gt (len .Values.ingress.tls) 0) }}://{{ (first .Values.ingress.hosts).host }}
{{- else -}}
{{ fail "set publicUrl (or enable the ingress with a host): Junction needs its public address for sign-in callbacks" }}
{{- end -}}
{{- end }}

{{/*
A secret value that survives upgrades: the value given, else the one already stored in the cluster, else a new
random one.  Pass a list: (root context, secret name, key, given value).
*/}}
{{- define "junction.stableSecret" -}}
{{- $ctx := index . 0 -}}{{- $name := index . 1 -}}{{- $key := index . 2 -}}{{- $given := index . 3 -}}
{{- if $given -}}
{{ $given }}
{{- else -}}
{{- $existing := lookup "v1" "Secret" $ctx.Release.Namespace $name -}}
{{- if and $existing $existing.data (hasKey $existing.data $key) -}}
{{ index $existing.data $key | b64dec }}
{{- else -}}
{{ randAlphaNum 48 }}
{{- end -}}
{{- end -}}
{{- end }}

{{- define "junction.imagePullSecrets" -}}
{{- with .Values.global.imagePullSecrets }}
imagePullSecrets:
{{- toYaml . | nindent 2 }}
{{- end }}
{{- end }}
