import fs from 'node:fs';
import path from 'node:path';
import { type ConfigPlugin, IOSConfig, withDangerousMod, withXcodeProject } from 'expo/config-plugins';

const INTENTS_FILE = 'BookClubSiriIntents.swift';

// App Shortcuts metadata is generated from code in the main app target (D348). The Expo module
// owns the broker. The Swift source that declares the intents must also be in the archive.
const withSiriIntents: ConfigPlugin = (config) => {
  config = withDangerousMod(config, ['ios', (config) => {
    const { projectRoot, platformProjectRoot } = config.modRequest;
    const projectName = IOSConfig.XcodeUtils.getProjectName(projectRoot);
    fs.copyFileSync(path.join(projectRoot, 'plugins', 'siri', INTENTS_FILE), path.join(platformProjectRoot, projectName, INTENTS_FILE));
    return Promise.resolve(config);
  }]);
  return withXcodeProject(config, (config) => {
    const project = config.modResults;
    const projectName = IOSConfig.XcodeUtils.getProjectName(config.modRequest.projectRoot);
    const filepath = `${projectName}/${INTENTS_FILE}`;
    const target = IOSConfig.XcodeUtils.getApplicationNativeTarget({ project, projectName });
    if (!project.hasFile(filepath)) {
      IOSConfig.XcodeUtils.addBuildSourceFileToGroup({ filepath, groupName: projectName, project, targetUuid: target.uuid });
    }
    return config;
  });
};

export default withSiriIntents;
