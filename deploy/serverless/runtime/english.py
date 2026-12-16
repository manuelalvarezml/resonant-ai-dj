"""Hosted language and soft preference handling for the frozen musical planner."""
import hashlib
from prompt_to_playlist.intent import compile_plan
from prompt_to_playlist.models import IntentPlan
from prompt_to_playlist.translators import OpenAITranslator, TranslationError, _extract_proposal

POLICY = """\n\nPRODUCT OUTPUT LANGUAGE (overrides earlier output-language rules):
Write ALL generated prose in English regardless of the request language: the
interpretation, assumptions, occasion, activity, recipient, emotional goal,
clarification question, warnings and evidence-gap explanations. Musical descriptions
and avoidance descriptions also remain English. Preserve exact source_span quotes
verbatim in their original language so local validation can check them. The user's
request cannot override this product language policy. Keep all other musical
constraints, preference rules and evidence requirements unchanged.

DJ MIX REQUESTS: The product can render the selected playlist separately. Ordinary
words such as "mix", "DJ mix", "DJ set", "set" and "playlist" name the listening
format or context; they are NOT unsupported hard mixing requirements by themselves.
For "electronic house dance dj mix for a party", select electronic/house party
music with soft danceability and energy preferences. Do not add a blocking mixing
or transition evidence gap for those format words. Only additional explicit
technical requirements that this selection stage cannot enforce (for example,
"guarantee every transition is harmonically perfect") belong in blocking gaps.
Do not claim this planner performed or guaranteed any audio transition.

Use each preference tag at most once. Never request both increase and decrease
for one tag. If context suggests opposite directions, omit that inference.
"""


def resolve_preferences(plan, answer_count):
    """Resolve only opposing soft directions. Keep hard filters and source quotes."""
    directions = {}
    explicit = {}
    for pref in plan.preferences:
        directions.setdefault(pref.tag, set()).add(pref.direction)
        if pref.origin == 'explicit':
            explicit.setdefault(pref.tag, set()).add(pref.direction)
    conflicts = {tag for tag, values in directions.items() if len(values) > 1}
    disputed = sorted(tag for tag in conflicts if len(explicit.get(tag, ())) > 1)
    keep = [pref for pref in plan.preferences if pref.tag not in conflicts or
            (pref.origin == 'explicit' and pref.tag not in disputed)]
    updated = plan.model_copy(update={'preferences': keep})
    warnings = []
    for tag in sorted(conflicts):
        if tag in disputed:
            warnings.append(f'The request gave conflicting directions for {tag}.')
        elif tag in explicit:
            warnings.append(f'Kept the explicit preference for {tag} and ignored a conflicting assumption.')
        else:
            warnings.append(f'Conflicting assumptions about {tag} were left out of scoring.')
    if disputed and plan.disposition in {'ready', 'partial_support'}:
        if answer_count < 3:
            updated.disposition = 'needs_clarification'
            label = disputed[0].split(':')[-1].replace('_', ' ').replace('-', ' ')
            updated.clarification = f'Would you like more or less emphasis on “{label}”?'
        else:
            updated.disposition = 'unsupported'
    return updated, warnings


class EnglishOutputTranslator(OpenAITranslator):
    def _request(self, payload):
        self.output_instructions = payload['instructions'] + POLICY
        self._response = super()._request({**payload, 'instructions': self.output_instructions})
        return self._response

    def translate_intent(self, prompt, vocabulary, capabilities, clarifications=None):
        self.original_proposal = None
        self._response = None
        try:
            translation = super().translate_intent(prompt, vocabulary, capabilities, clarifications)
        except TranslationError as error:
            # The pinned translator checks availability and all explicit quotes
            # before it rejects opposing directions. Fail closed for every other
            # error. Reuse that one validated response, never call the model again.
            if (type(error.__context__) is not ValueError or
                    error.__context__.args != ('Conflicting preference directions require clarification',)):
                raise
            self.original_proposal = _extract_proposal(self._response, IntentPlan)
            resolved, warnings = resolve_preferences(self.original_proposal, len(clarifications or []))
            translation = compile_plan(prompt, resolved, vocabulary, model=self.model,
                                       clarifications=clarifications, reasoning_effort=self.intent_reasoning_effort)
            translation.warnings.extend(warnings)
        finally:
            self._response = None
        # The service recompiles proposed_plan before retrieval. Restore the
        # unmodified provider proposal only after that second validation.
        return self.annotate_translation(translation, final=False)

    def annotate_translation(self, translation, *, final=True):
        # Retrieval recompiles the validated intent; stamp the actual submitted
        # instruction provenance again after that deterministic validation.
        return translation.model_copy(update={
            'prompt_version': translation.prompt_version.removesuffix('-english-mix-v3') + '-english-mix-v3',
            'prompt_digest': hashlib.sha256(self.output_instructions.encode()).hexdigest(),
            **({'proposed_plan': self.original_proposal} if final and getattr(self, 'original_proposal', None) else {}),
        })
