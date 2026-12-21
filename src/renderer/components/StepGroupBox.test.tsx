import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import StepGroupBox from './StepGroupBox';

describe('StepGroupBox', () => {
  it('draws the name, step count, actions area and steps', () => {
    const html = renderToStaticMarkup(
      <StepGroupBox as="div" label="Section Nightly" title="Nightly" enabled count={2} actions={<button>Run this section</button>}>
        <ol />
      </StepGroupBox>
    );
    expect(html).toContain('class="step-group-card"');
    expect(html).toContain('aria-label="Section Nightly"');
    expect(html).toContain('<div class="step-group-title">Nightly</div>');
    expect(html).toContain('2 steps');
    expect(html).toContain('<div class="step-group-actions"><button>Run this section</button></div>');
    expect(html).toContain('<div class="step-group-body"><ol></ol></div>');
    expect(html).not.toContain('Off');
  });

  it('dims a section that is off and says so, unless told a switch already does', () => {
    const off = renderToStaticMarkup(<StepGroupBox as="div" label="Section G" title="G" enabled={false} count={1} />);
    expect(off).toContain('class="step-group-card is-off"');
    expect(off).toContain('1 step<');
    expect(off).toContain('<span class="badge subtle">Off</span>');
    const switched = renderToStaticMarkup(<StepGroupBox as="div" label="Section G" title="G" enabled={false} offBadge={false} />);
    expect(switched).toContain('is-off');
    expect(switched).not.toContain('badge');
  });

  it('has a fold button, open by default, and can start folded with only the header drawn', () => {
    const open = renderToStaticMarkup(
      <StepGroupBox as="div" label="Section G" title="G" enabled count={2} footer={<i>footer</i>}>
        <ol />
      </StepGroupBox>
    );
    expect(open).toContain('aria-expanded="true"');
    expect(open).toContain('step-group-body');
    expect(open).toContain('footer');
    const folded = renderToStaticMarkup(
      <StepGroupBox as="div" label="Section G" title="G" enabled count={2} defaultCollapsed footer={<i>footer</i>}>
        <ol />
      </StepGroupBox>
    );
    expect(folded).toContain('aria-expanded="false"');
    expect(folded).toContain('is-collapsed');
    expect(folded).toContain('2 steps');
    expect(folded).not.toContain('step-group-body');
    expect(folded).not.toContain('footer');
  });

  it('leaves out the fold button when not collapsible', () => {
    const html = renderToStaticMarkup(<StepGroupBox as="div" label="Section G" title="G" enabled collapsible={false} />);
    expect(html).not.toContain('step-group-fold');
  });
});

describe('StepGroupBox badge', () => {
  it('shows what it is given after the step count, and nothing when given nothing', () => {
    const with_ = renderToStaticMarkup(<StepGroupBox as="div" label="Section G" title="G" enabled count={1} badge={<i>on holocron</i>} />);
    expect(with_).toContain('<i>on holocron</i>');
    expect(with_.indexOf('1 step')).toBeLessThan(with_.indexOf('on holocron'));
    expect(renderToStaticMarkup(<StepGroupBox as="div" label="Section G" title="G" enabled count={1} />)).not.toContain('<i>');
  });
});
