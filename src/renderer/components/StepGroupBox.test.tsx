import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import StepGroupBox from './StepGroupBox';

describe('StepGroupBox', () => {
  it('draws the name, step count, actions area and steps', () => {
    const html = renderToStaticMarkup(
      <StepGroupBox as="div" label="Group Nightly" title="Nightly" enabled count={2} actions={<button>Run this group</button>}>
        <ol />
      </StepGroupBox>
    );
    expect(html).toContain('class="step-group-card"');
    expect(html).toContain('aria-label="Group Nightly"');
    expect(html).toContain('<div class="step-group-title">Nightly</div>');
    expect(html).toContain('2 steps');
    expect(html).toContain('<div class="step-group-actions"><button>Run this group</button></div>');
    expect(html).toContain('<div class="step-group-body"><ol></ol></div>');
    expect(html).not.toContain('Off');
  });

  it('dims a group that is off and says so, unless told a switch already does', () => {
    const off = renderToStaticMarkup(<StepGroupBox as="div" label="Group G" title="G" enabled={false} count={1} />);
    expect(off).toContain('class="step-group-card is-off"');
    expect(off).toContain('1 step<');
    expect(off).toContain('<span class="badge subtle">Off</span>');
    const switched = renderToStaticMarkup(<StepGroupBox as="div" label="Group G" title="G" enabled={false} offBadge={false} />);
    expect(switched).toContain('is-off');
    expect(switched).not.toContain('badge');
  });
});
