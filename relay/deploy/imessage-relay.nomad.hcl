job "imessage-relay" {
  datacenters = ["dc1"]
  type        = "service"

  update {
    max_parallel      = 1
    min_healthy_time  = "15s"
    healthy_deadline  = "3m"
    progress_deadline = "10m"
    auto_revert       = true
  }

  group "app" {
    count = 1

    network {
      port "http" {
        to = 3000
      }
    }

    service {
      name = "imessage-relay"
      port = "http"

      meta {
        public_hostname = "relay.example.net"
      }

      check {
        name     = "imessage-relay-ready"
        type     = "http"
        path     = "/healthz"
        interval = "10s"
        timeout  = "3s"
      }
    }

    task "relay" {
      driver = "docker"

      config {
        image      = "ghcr.io/francisschmaltz/imessage-relay:latest"
        force_pull = true
        ports      = ["http"]
      }

      env {
        PUBLIC_BASE_URL = "https://relay.example.net"
        HOST            = "0.0.0.0"
      }

      template {
        destination          = "secrets/relay.env"
        env                  = true
        change_mode          = "restart"
        perms                = "0600"
        error_on_missing_key = true

        data = <<-EOT
          {{ with nomadVar "nomad/jobs/imessage-relay" }}
          DATABASE_URL={{ .DATABASE_URL.Value | toJSON }}
          STATE_ENCRYPTION_KEY={{ .STATE_ENCRYPTION_KEY.Value | toJSON }}
          ADMIN_EMAILS={{ .ADMIN_EMAILS.Value | toJSON }}
          DUO_OIDC_ISSUER={{ .DUO_OIDC_ISSUER.Value | toJSON }}
          DUO_CLIENT_ID={{ .DUO_CLIENT_ID.Value | toJSON }}
          DUO_CLIENT_SECRET={{ .DUO_CLIENT_SECRET.Value | toJSON }}
          OPEN_WEBUI_CLIENT_ID={{ .OPEN_WEBUI_CLIENT_ID.Value | toJSON }}
          OPEN_WEBUI_CLIENT_SECRET={{ .OPEN_WEBUI_CLIENT_SECRET.Value | toJSON }}
          OPEN_WEBUI_REDIRECT_URI={{ .OPEN_WEBUI_REDIRECT_URI.Value | toJSON }}
          {{ range $key, $item := . }}{{ if or (eq $key "TRANSCRIPTION_URL") (eq $key "TRANSCRIPTION_MODEL") (eq $key "TRANSCRIPTION_TOKEN") }}
          {{ $key }}={{ $item.Value | toJSON }}
          {{ end }}{{ end }}
          {{ end }}
        EOT
      }

      resources {
        cpu    = 250
        memory = 256
      }

      kill_signal  = "SIGTERM"
      kill_timeout = "30s"
    }
  }
}
