FROM node:26.15.1-alpine3.24@sha256:dd6f241b9c59c6b93629e3b597f4581a834bce342b9834a68cd6cb264abe113f AS node
FROM alpine:3.24.4@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf AS runtime
# Populate a shell-less root using signed packages and retain their APK metadata.
RUN mkdir -p /runtime/etc/apk /runtime/tmp \
    && chmod 1777 /runtime/tmp \
    && cp -r /etc/apk/keys /etc/apk/repositories /runtime/etc/apk/ \
    && apk --root /runtime --initdb --no-scripts --no-cache add \
        alpine-release ca-certificates-bundle libatomic libstdc++ musl tzdata \
    && echo 'nonroot:x:65532:65532:nonroot:/home/nonroot:/sbin/nologin' > /runtime/etc/passwd \
    && echo 'nonroot:x:65532:' > /runtime/etc/group
COPY --from=node /usr/local/bin/node /runtime/usr/bin/node
# Verify the shipped binary with the actual runtime libraries before packaging.
RUN chroot /runtime /usr/bin/node -e "if (process.versions.node !== '26.15.1' || !process.versions.undici) process.exit(1)"
FROM scratch
COPY --from=runtime /runtime/ /
ENV NPM_CONFIG_UPDATE_NOTIFIER=false SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt \
    PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
# Atlas has no SQL dependency. Keep the embedded SQLite module inaccessible.
ENTRYPOINT ["/usr/bin/node", "--no-experimental-sqlite"]
USER 65532
WORKDIR /app
COPY --chown=65532:65532 package.json server.js ./
COPY --chown=65532:65532 src ./src
COPY --chown=65532:65532 public ./public
ENV NODE_ENV=production PORT=8080
EXPOSE 8080
CMD ["server.js"]
