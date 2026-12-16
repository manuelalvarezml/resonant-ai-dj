"""The product language rule reaches the provider without changing the request."""
import hashlib
import importlib.util
import json
from pathlib import Path
from prompt_to_playlist.translators import OpenAITranslator

spec=importlib.util.spec_from_file_location('english_policy',Path(__file__).parents[1]/'runtime/english.py')
module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)

def test_english_output_policy_is_last_and_input_and_schema_are_unchanged(monkeypatch):
    sent=[]
    monkeypatch.setattr(OpenAITranslator,'_request',lambda self,payload:sent.append(payload) or {'ok':True})
    translator=module.EnglishOutputTranslator(api_key='test-key',model='test-model')
    payload={'instructions':'Keep interpretation in the user language.','input':[{'role':'user','content':'house para una fiesta'}],'text':{'format':{'strict':True}}}
    assert translator._request(payload)=={'ok':True}
    assert sent[0]['input']==payload['input'] and sent[0]['text']==payload['text']
    assert sent[0]['instructions'].endswith(module.POLICY)
    assert 'NOT unsupported hard mixing requirements by themselves' in sent[0]['instructions']
    assert payload['instructions']=='Keep interpretation in the user language.'

def test_translator_records_the_actual_language_instruction_digest(monkeypatch):
    from prompt_to_playlist.models import Translation,PlaylistQuery
    translator=module.EnglishOutputTranslator(api_key='test-key',model='test-model')
    def translate(self,*args,**kwargs):
        self.output_instructions='Actual instructions'+module.POLICY
        return Translation(request_text='house',query=PlaylistQuery(),provider='openai',model='test-model',prompt_version='frozen',vocabulary_id='test')
    monkeypatch.setattr(OpenAITranslator,'translate_intent',translate)
    result=translator.translate_intent('house',None,None)
    assert result.prompt_version=='frozen-english-mix-v3'
    assert result.prompt_digest==hashlib.sha256(translator.output_instructions.encode()).hexdigest()

def test_recompiled_translation_can_be_stamped_without_changing_its_query():
    from prompt_to_playlist.models import Translation,PlaylistQuery
    translator=module.EnglishOutputTranslator(api_key='test-key',model='test-model')
    translator.output_instructions='frozen instructions'+module.POLICY
    validated=Translation(request_text='DJ mix',query=PlaylistQuery(required_tags=['genre:house']),provider='openai',model='test-model',prompt_version='frozen',vocabulary_id='test')
    stamped=translator.annotate_translation(validated)
    assert stamped.query==validated.query and stamped.request_text==validated.request_text
    assert stamped.prompt_digest==hashlib.sha256(translator.output_instructions.encode()).hexdigest()
    assert translator.annotate_translation(stamped)==stamped


def jazz_search(monkeypatch, origins, *, bad_quote=False, answers=0):
    from prompt_to_playlist.models import Catalog, Vocabulary, ClarificationAnswer
    from prompt_to_playlist.service import build_playlist
    evidence = lambda tag: dict(tag=tag, authority='benchmark_estimate', source='fixture')
    cat = Catalog(catalog_id='songs', tracks=[
        dict(track_id='1', title='Jazz', tags=[evidence('genre:jazz'), evidence('mood:happy')]),
        dict(track_id='2', title='Other', tags=[evidence('mood:happy')])])
    voc = Vocabulary(vocabulary_id='v', descriptors=[
        dict(id=tag, description=tag) for tag in ('genre:jazz', 'mood:happy')])
    plan = dict(disposition='ready', interpretation='Jazz', occasion=None, activity=None,
                recipient=None, emotional_goal=None, bpm=None, count=10, count_source=None,
                order='relevance', order_source=None, assumptions=[], excluded_track_ids=[],
                constraints=[dict(mode='all', tags=['genre:jazz'], source_span='rock' if bad_quote else 'jazz')],
                preferences=[dict(tag='mood:happy', direction=d, origin=o, source_span='happy')
                             for d,o in zip(('increase','decrease'),origins)],
                evidence_gaps=[], clarification=None)
    calls = []
    def respond(self,payload):
        calls.append(payload)
        return dict(status='completed',output=[dict(type='message',role='assistant',status='completed',
                    content=[dict(type='output_text',text=json.dumps(plan))])])
    monkeypatch.setattr(OpenAITranslator, '_request', respond)
    t = module.EnglishOutputTranslator(api_key='test-key',model='test-model')
    run = build_playlist('Happy jazz',cat,voc,t,clarifications=[
        ClarificationAnswer(question='Style?',answer='Jazz') for _ in range(answers)])
    run.translation = t.annotate_translation(run.translation)
    assert len(calls)==1
    assert len(run.translation.proposed_plan.preferences)==2
    assert run.translation.query.required_tags==['genre:jazz']
    return run


def test_opposing_inferences_preserve_genre_and_audit_without_second_request(monkeypatch):
    run=jazz_search(monkeypatch, ['inferred','inferred'])
    assert [m.track.track_id for m in run.result.matches]==['1']
    assert run.translation.query.preferences==[]
    assert any('mood:happy' in warning for warning in run.warnings)


def test_explicit_preference_wins_in_either_order(monkeypatch):
    for pair, direction in [(['explicit','inferred'],'increase'), (['inferred','explicit'],'decrease')]:
        result=jazz_search(monkeypatch,pair)
        assert [pref.direction for pref in result.translation.query.preferences]==[direction]


def test_conflicting_explicit_preferences_require_clarification_or_stop(monkeypatch):
    for count,status in [(0,'needs_clarification'),(3,'unsupported')]:
        run=jazz_search(monkeypatch,['explicit','explicit'],answers=count)
        assert run.status==status and run.result is None
        assert bool(run.translation.plan.clarification)==(count==0)


def test_conflicts_cannot_hide_an_invalid_hard_filter(monkeypatch):
    import pytest
    from prompt_to_playlist.translators import TranslationError
    with pytest.raises(TranslationError):
        jazz_search(monkeypatch,['inferred','inferred'],bad_quote=True)
