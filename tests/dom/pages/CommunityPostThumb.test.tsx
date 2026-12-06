// @vitest-environment jsdom
// 票 64：社区行内缩略图 —— 后台取图失败不得把「有封面」的帖子永久钉成音符图标。
//
// 锁的是两档不混（票 24）：
//   - 帖子没给封面（coverUrl == null）→ 虚线音符图标，不发任何请求；
//   - 帖子给了封面但取图失败 → `<img>` 留在本机 → 直链的降级链上，直链也失败才落 ImageOff。
import '@testing-library/jest-dom/vitest';
import { describe, expect, it } from 'vitest';
import { act, fireEvent, render, waitFor } from '@testing-library/react';
import CommunityPostThumb from '@/src/pages/projects/components/CommunityPostThumb';
import type { PostCandidate } from '@/src/community/bestdori/mapping';
import { assetThumbUrl } from '@/src/community/assetUrls';
import { makeFakeCommunityTransport } from '@/tests/support/communityTransport';

const AUDIO_URL = 'https://bestdori.com/api/upload/file/d936a1';
const COVER_URL = 'https://bestdori.com/api/upload/file/247c2b';

const POST: PostCandidate = {
  postId: 248468,
  title: 'All You Wanted (GBP Edit)',
  charter: 'Envy',
  charterUsername: 'envy09',
  artists: 'Michelle Branch',
  diff: 3,
  level: 24,
  time: 1789214607000,
  song: { kind: 'custom', audioUrl: AUDIO_URL, coverUrl: COVER_URL },
};

/** 冲掉「取图失败 → catch」这条微任务链（jsdom 下没有真实网络回调） */
async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

describe('票 64 · 社区行内缩略图', () => {
  it('后台取图失败：不钉成音符图标，<img> 继续走本机 → 直链；直链也失败才出断图图标', async () => {
    // 没打桩的 binary 请求直接抛（非退避类错误）→ 后台取图失败
    const transport = makeFakeCommunityTransport({});
    const { container } = render(<CommunityPostThumb post={POST} transport={transport} />);

    // jsdom 没有 IntersectionObserver → 直出；本机缩略图优先
    await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
    expect(container.querySelector('img')!.getAttribute('src')).toBe(assetThumbUrl(COVER_URL));

    // 后台取图失败已落地：不变成「无封面」的音符图标（票 64 前这里会摘掉整棵 <img>）
    await flush();
    expect(transport.requests).toHaveLength(1);
    expect(container.querySelector('.off-row__thumb')?.classList.contains('is-empty')).toBe(false);
    expect(container.querySelector('img')).not.toBeNull();

    // 本机没有 → 直链；直链也失败 → 断图图标（失败档，仍不是音符图标）
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')!.getAttribute('src')).toBe(COVER_URL);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.off-row__thumb')?.classList.contains('is-empty')).toBe(false);
    expect(container.querySelector('svg')).not.toBeNull();
  });

  it('帖子没给封面：直接虚线音符图标，不发任何取图请求', () => {
    const transport = makeFakeCommunityTransport({});
    const { container } = render(
      <CommunityPostThumb post={{ ...POST, song: { kind: 'custom', audioUrl: AUDIO_URL, coverUrl: null } }} transport={transport} />,
    );

    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.off-row__thumb')?.classList.contains('is-empty')).toBe(true);
    expect(transport.requests).toHaveLength(0);
  });
});
