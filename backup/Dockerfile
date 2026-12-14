FROM postgres:18-alpine
RUN apk add --no-cache aws-cli bash
COPY backup.sh /backup.sh
CMD ["bash", "/backup.sh"]
