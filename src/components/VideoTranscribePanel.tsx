import React from 'react';
import MediaDownloadPanel, { MediaDownloadPanelProps } from './MediaDownloadPanel';

export type VideoTranscribePanelProps = MediaDownloadPanelProps;

export default function VideoTranscribePanel(props: VideoTranscribePanelProps) {
  return <MediaDownloadPanel {...props} />;
}
