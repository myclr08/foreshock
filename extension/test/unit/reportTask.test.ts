import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { ceTaskIdFromOutput, parseProperties, parseReportTask, readReportTask } from '../../src/core/reportTask';
import { fixture, tempDir, writeFile } from './helpers';

describe('report-task.txt', () => {
  it('parses the file the scanner writes (recorded from 26.2)', () => {
    const task = parseReportTask(fixture('sonar', '26.2', 'report-task.txt'));
    expect(task).toMatchObject({
      projectKey: 'foreshock-sample',
      serverUrl: 'http://127.0.0.1:9000',
      serverVersion: '26.2.0.119303',
      ceTaskId: 'cc9de2fd-4332-4aa7-8e88-6c009012662a',
    });
  });

  it('handles Java properties escapes, comments, separators and continuation lines', () => {
    const props = parseProperties('#c\n! c\nserverUrl=http\\://h\\:9000\npullRequest : foreshock-a\nkey value\nlong=a\\\n   b\nuni=\\u00e7\n');
    expect(props).toEqual({ serverUrl: 'http://h:9000', pullRequest: 'foreshock-a', key: 'value', long: 'ab', uni: 'ç' });
  });

  it('reads it from .sonarqube/out/.sonar', () => {
    const { dir, cleanup } = tempDir();
    try {
      expect(readReportTask(dir)).toEqual({});
      writeFile(path.join(dir, '.sonarqube', 'out', '.sonar', 'report-task.txt'), 'ceTaskId=abc\n');
      expect(readReportTask(dir).task?.ceTaskId).toBe('abc');
    } finally {
      cleanup();
    }
  });

  it('finds the task id in the scanner output as a fallback', () => {
    expect(ceTaskIdFromOutput('INFO: More about the report processing at https://s/api/ce/task?id=AY-1_x')).toBe('AY-1_x');
    expect(ceTaskIdFromOutput('nothing')).toBeUndefined();
  });
});
