---
name: multimodal-routing
version: 1
slot: multimodal_routing
description: 多模态分流与候选模型剥离时的客观事实注入模板（只报来源与事实，不用「我」预判感受）
---

## direct_audio_ref
[附带了音频原声，可直接聆听：{{ref}}]

## direct_video_ref
[附带了视频原片，可直接观看：{{ref}}]

## sync_digest_image
[图片理解转述（当前主模型未直看原图，以下为摘要通道客观描述）：{{digest}}]

## sync_digest_audio
[音频理解转述（当前主模型未直听原声，以下为摘要通道客观描述）：{{digest}}]

## sync_digest_video
[视频理解转述（当前主模型未直看原片，以下为摘要通道客观描述）：{{digest}}]

## fallback_image
[附带了图片（{{refs}}），当前主模型与摘要通道均未启用图片输入，暂无法查看画面]

## fallback_audio
[附带了音频（{{ref}}），当前主模型与摘要通道均未启用音频输入，暂无法聆听原声]

## fallback_video
[附带了视频（{{ref}}），当前主模型与摘要通道均未启用视频或画面输入，暂无法查看内容]

## stripped_audio_user
[附带了音频原声，但当前模型暂不支持直听]

## stripped_audio_tool
音频原声已省略（当前模型暂不支持直听）

## stripped_video_user
[附带了视频原片，但当前模型暂不支持直看]

## stripped_video_tool
视频原片已省略（当前模型暂不支持直看）
