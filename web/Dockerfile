FROM nginx:1.27-alpine
# Direcciones internas (por defecto, nombres de EasyPanel del proyecto web_solucionesapp)
ENV TRACCAR_UPSTREAM=web_solucionesapp_traccar:8082 \
    API_UPSTREAM=web_solucionesapp_api_gps:3610
COPY nginx.conf.template /etc/nginx/templates/default.conf.template
COPY dist/ /usr/share/nginx/html/

# Traccar rellena estos marcadores en el index; aqui los fijamos al construir.
RUN sed -i -e 's/\${title}/Velozatech/g' -e 's/\${description}/Plataforma de rastreo GPS/g' -e 's/\${colorPrimary}/#2e7bff/g' /usr/share/nginx/html/index.html
