# Foreshock

Foreshock is a VS Code extension for .NET developers on teams that use SonarQube
(Developer Edition or higher). Before you open a pull request it:

1. builds your solution **without restore**, sends a **pull request analysis** of your branch
   (compared with `master`) to your SonarQube server and lists the **code smells** it finds;
2. runs your **unit tests**, sends the **coverage** report with the analysis and tells you whether
   the **quality gate** (for example, coverage on new code) passes.

You enter the server URL and a personal token once.

> Status: in development. Foreshock is not affiliated with SonarSource. SonarQube and
> SonarScanner are trademarks of SonarSource SA.
