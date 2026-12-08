# nginx reads its certificate only at start; reload when the CSI driver renews it.
served=$(sha256sum /tls/tls.crt)
while sleep 60; do
  current=$(sha256sum /tls/tls.crt)
  [ "$current" != "$served" ] && nginx -s reload && served=$current
done &
exec nginx -g 'daemon off;'
