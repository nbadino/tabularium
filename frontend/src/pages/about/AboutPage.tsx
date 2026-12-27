/** What Tabularium is, how it is built and what it can run. The only presentation page of the app. */
import { useEffect, useState } from 'react'
import { LogoMark } from '../../app/Logo'
import { useI18n } from '../../i18n'
import { apiGet } from '../../lib/api'
import type { HealthResponse } from '../../lib/types'
import { AboutExample } from './AboutExample'
import { AboutLogo } from './AboutLogo'
import { AboutModels } from './AboutModels'
import { AboutPlan } from './AboutPlan'
import './about.css'

const SECTIONS = ['plan', 'example', 'structure', 'models'] as const
const REPO = 'https://github.com/nbadino/tabularium'

function Arrow({ back = false }: { back?: boolean }) {
  return (
    <svg viewBox="0 0 100 9" preserveAspectRatio="none" aria-hidden="true">
      <path
        d={back ? 'M100 4.5H0M7 .8 0 4.5 7 8.2' : 'M0 4.5H100M93 .8 100 4.5 93 8.2'}
        fill="none"
        stroke="currentColor"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  )
}

export default function AboutPage() {
  const { t } = useI18n()
  const [version, setVersion] = useState<string | null>(null)
  useEffect(() => {
    let alive = true
    // Without the version the footer names only the licence.
    apiGet<HealthResponse>('/health')
      .then((h) => alive && setVersion(h.version))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])

  return (
    <article className="about">
      <AboutLogo>
        <nav aria-label={t('about.sections')}>
          {SECTIONS.map((id) => (
            <a key={id} href={`#${id}`}>
              {t(`about.${id}`)}
            </a>
          ))}
        </nav>
      </AboutLogo>

      <section className="about-w about-project">
        <h2>{t('about.project')}</h2>
        <div>
          <p>{t('about.projectBody')}</p>
          <p>{t('about.nameOrigin')}</p>
        </div>
      </section>

      <AboutPlan />
      <AboutExample />

      <section className="about-w" id="structure">
        <h2>{t('about.structure')}</h2>
        <p className="about-lead">{t('about.structureBody')}</p>
        <div className="about-arch">
          <div>
            <h3>{t('about.server')}</h3>
            <ul>
              <li>
                <b>{t('about.ui')}</b>
                {t('about.uiBody')}
              </li>
              <li>
                <b>{t('about.service')}</b>
                {t('about.serviceBody')}
              </li>
              <li>
                <b>{t('about.storage')}</b>
                {t('about.storageBody')}
              </li>
            </ul>
          </div>
          <div className="about-link">
            <div>
              {t('about.toRead')}
              <Arrow />
            </div>
            <div>
              {t('about.toCheck')}
              <Arrow back />
            </div>
          </div>
          <div className="about-out">
            <h3>{t('about.execution')}</h3>
            <ul>
              <li>
                <b>{t('about.local')}</b>
                {t('about.localBody')}
              </li>
              <li>
                <b>{t('about.rentedGpu')}</b>Vast.ai, RunPod, Modal
              </li>
              <li>
                <b>{t('about.ssh')}</b>
                {t('about.sshBody')}
              </li>
              <li>
                <b>{t('about.hostedApi')}</b>
                {t('about.hostedApiBody')}
              </li>
            </ul>
          </div>
        </div>
      </section>

      <AboutModels />

      <section className="about-end">
        <div className="about-w">
          <h2>{t('about.principles')}</h2>
          <dl>
            {(['p1', 'p2', 'p3', 'p4'] as const).map((p) => (
              <div key={p}>
                <dt>{t(`about.${p}`)}</dt>
                <dd>{t(`about.${p}Body`)}</dd>
              </div>
            ))}
          </dl>
          <footer>
            <span>
              <LogoMark size={18} />
              {version ? t('about.license', { version }) : t('about.licenseOnly')}
            </span>
            <a href="https://nbadino.github.io/tabularium/" target="_blank" rel="noreferrer">
              {t('about.docs')}
            </a>
            <a href={REPO} target="_blank" rel="noreferrer">
              {t('about.source')}
            </a>
            <a href={`${REPO}/blob/main/CITATION.cff`} target="_blank" rel="noreferrer">
              {t('about.cite')}
            </a>
          </footer>
        </div>
      </section>
    </article>
  )
}
