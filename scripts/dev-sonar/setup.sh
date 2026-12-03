#!/usr/bin/env bash
# Download and configure a root-less SonarQube Community Build, a portable
# Temurin JDK and the .NET scanner tools under <repo>/.dev-sonar/.
# Idempotent: already-verified downloads and extracted trees are reused.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

for cmd in curl unzip tar sha256sum jq dotnet git; do
  command -v "$cmd" >/dev/null || die "required command not found: $cmd"
done

mkdir -p "$DOWNLOADS_DIR" "$DATA_DIR" "$LOGS_DIR" "$TEMP_DIR" "$WORK_DIR"

fetch() { # fetch URL DEST
  local url="$1" dest="$2"
  if [[ -s "$dest" ]]; then return 0; fi
  log "downloading $url"
  curl -fsSL --retry 3 -o "$dest.part" "$url"
  mv "$dest.part" "$dest"
}

verify() { # verify FILE SHA256
  local file="$1" expected="$2" actual
  actual="$(sha256sum "$file" | cut -d' ' -f1)"
  if [[ "$actual" != "$expected" ]]; then
    rm -f "$file"
    die "checksum mismatch for $file (expected $expected, got $actual); file removed"
  fi
  log "checksum OK: $(basename "$file")"
}

# Extract an archive into its own fresh, empty directory.
extract_into() { # extract_into ARCHIVE TARGET_DIR
  local archive="$1" target="$2" tmp="$2.extracting"
  rm -rf "$tmp"; mkdir -p "$tmp"
  case "$archive" in
    *.zip) unzip -q "$archive" -d "$tmp" ;;
    *.tar.gz) tar -xzf "$archive" -C "$tmp" ;;
    *) die "unknown archive type: $archive" ;;
  esac
  rm -rf "$target"; mv "$tmp" "$target"
}

# --- Temurin JDK ------------------------------------------------------------
jdk_archive="$DOWNLOADS_DIR/$JDK_FILE"
fetch "$JDK_URL" "$jdk_archive"
# Pinned checksum, cross-checked with the one Adoptium publishes next to the asset.
published_jdk_sha="$(curl -fsSL "$JDK_URL.sha256.txt" | cut -d' ' -f1 || true)"
if [[ -n "$published_jdk_sha" && "$published_jdk_sha" != "$JDK_SHA256" ]]; then
  die "pinned JDK checksum differs from the published one ($published_jdk_sha)"
fi
verify "$jdk_archive" "$JDK_SHA256"
if [[ ! -x "$JDK_DIR/$JDK_RELEASE/bin/java" ]]; then
  log "extracting JDK"
  extract_into "$jdk_archive" "$JDK_DIR"
fi
log "java: $("$(java_home)/bin/java" -version 2>&1 | head -n1)"

# --- SonarQube Community Build ---------------------------------------------
sq_archive="$DOWNLOADS_DIR/sonarqube-${SONARQUBE_VERSION}.zip"
fetch "$SONARQUBE_URL" "$sq_archive"
fetch "$SONARQUBE_URL.sha256" "$sq_archive.sha256"
verify "$sq_archive" "$(tr -d '[:space:]' < "$sq_archive.sha256")"
if [[ ! -d "$SONARQUBE_DIR/sonarqube-${SONARQUBE_VERSION}" ]]; then
  log "extracting SonarQube ${SONARQUBE_VERSION}"
  extract_into "$sq_archive" "$SONARQUBE_DIR"
fi
SQ_HOME="$(sonar_home)"

# Configuration: bind to loopback only, keep data/logs/temp outside the
# extracted tree so setup.sh can re-extract without losing state.
conf="$SQ_HOME/conf/sonar.properties"
marker="# --- foreshock dev-sonar ---"
if ! grep -qF "$marker" "$conf"; then
  cat >> "$conf" <<PROPS

$marker
sonar.web.host=127.0.0.1
sonar.web.port=${SONAR_PORT}
sonar.path.data=${DATA_DIR}
sonar.path.logs=${LOGS_DIR}
sonar.path.temp=${TEMP_DIR}
# Keep the footprint small on a developer machine.
sonar.web.javaOpts=-Xmx1G -Xms128m -XX:+HeapDumpOnOutOfMemoryError
sonar.ce.javaOpts=-Xmx1G -Xms128m -XX:+HeapDumpOnOutOfMemoryError
sonar.search.javaOpts=-Xmx1G -Xms1G -XX:MaxDirectMemorySize=256m -XX:+HeapDumpOnOutOfMemoryError
sonar.telemetry.enable=false
PROPS
  log "configured $conf"
fi

# --- .NET tools (local tool path, nothing installed globally) --------------
mkdir -p "$TOOLS_DIR"
install_tool() { # install_tool PACKAGE VERSION COMMAND
  local pkg="$1" ver="$2" cmd="$3"
  if [[ -x "$TOOLS_DIR/$cmd" ]] && dotnet tool list --tool-path "$TOOLS_DIR" | grep -qiE "^$pkg +$ver "; then
    return 0
  fi
  log "installing $pkg $ver into $TOOLS_DIR"
  dotnet tool update "$pkg" --version "$ver" --tool-path "$TOOLS_DIR" >/dev/null
}
install_tool dotnet-sonarscanner "$SCANNER_VERSION" dotnet-sonarscanner
install_tool dotnet-coverage "$DOTNET_COVERAGE_VERSION" dotnet-coverage

log "setup complete: SonarQube $SONARQUBE_VERSION in $SQ_HOME"
