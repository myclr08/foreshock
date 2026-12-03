#!/usr/bin/env bash
# Stop the local SonarQube (graceful; sonar.sh escalates if needed).
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"
sonar_sh stop
