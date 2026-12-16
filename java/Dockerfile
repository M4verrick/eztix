# One recipe for every Java service: docker build --build-arg SERVICE=ballot .
# Unit tests (all modules): docker build --target test .
FROM maven:3-eclipse-temurin-25 AS build
WORKDIR /src
COPY pom.xml .
COPY common/pom.xml common/
COPY catalogue/pom.xml catalogue/
COPY ballot/pom.xml ballot/
COPY order/pom.xml order/
RUN --mount=type=cache,target=/root/.m2 mvn -q -B dependency:go-offline -pl common,catalogue,ballot,order || true
COPY . .
ARG SERVICE=catalogue
RUN --mount=type=cache,target=/root/.m2 mvn -q -B -DskipTests -pl ${SERVICE} -am package

FROM build AS test
RUN --mount=type=cache,target=/root/.m2 mvn -B test

FROM eclipse-temurin:25-jre-alpine
RUN adduser -D -u 10001 app
USER app
ARG SERVICE
COPY --from=build /src/${SERVICE}/target/app.jar /app.jar
ENV JAVA_TOOL_OPTIONS="-XX:MaxRAMPercentage=70 -Duser.timezone=UTC -XX:+UseSerialGC"
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=60s CMD wget -qO- http://127.0.0.1:8080/actuator/health/readiness || exit 1
ENTRYPOINT ["java", "-jar", "/app.jar"]
